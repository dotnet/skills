#!/usr/bin/env python3
"""DSC wait guard: agents wait for long commands in silence, and every wait has a time limit.

A subagent that waits costs a full turn per check. The guard turns two habits into rules:

- A command the harness moved to the background wakes its agent when it finishes, so the agent
  must end its turn instead of polling (the agent's wait is armed for 30 minutes).
- A shell loop that waits for a condition needs a time limit, or it can hang forever.

An armed agent is disarmed only by real work: a file edit, a subagent call, or a shell command
that is neither a wait call nor a peek (a peek only runs read-only programs such as tail or cat,
the way an agent reads the result after it is woken). Every other passive tool leaves it armed.

What the guard does with a wait:

- Armed (a moved command is running): a Monitor, a sleep or a poll is denied (rule armed-wait).
- Bash wait loop or tail -f with no time limit: rewritten, not denied (rule unbounded-bash). The
  loop statement becomes ``timeout 540 bash -c '<loop>'`` and the other statements of the command
  run unchanged; a command that cannot be split safely is wrapped whole the same way. The script
  goes in the -c argument, never on stdin, so a later ssh, read or cat - still reads the real
  stdin. The tool timeout becomes 600000 ms and the agent is told what was wrapped in
  additionalContext. No permission decision is made.
- A command started with run_in_background cannot hang its agent: it is never rewritten or denied
  for an unbounded wait (the armed rule still applies).
- PowerShell wait loop with no deadline: denied, with a one-line correct example (unbounded-ps).

Wait words count only as command words: quoted strings, here-document bodies and the folders of
path-like tokens are removed first, so ``git commit -m "retry until ok, then sleep"``,
``grep -n "while" x.al``, ``dotnet test --filter Sleep`` and ``cat src/Sleep/x.cs`` are not waits.
The script of ``bash -c '<script>'`` and ``pwsh -Command "<script>"`` is still read as commands.

Every decision sends one telemetry event through tools/metrics/hook_event.py (emit_hook), when
that module is there; DSC_WAIT_GUARD_NO_TELEMETRY=1 turns the event off (the self-test sets it).

Usage:
    wait_guard.py hook        PreToolUse and PostToolUse hook: reads the tool call JSON on stdin
                              and prints a decision (deny, rewrite, or quiet context) when one
                              applies.

Kill switch: DSC_WAIT_GUARD_DISABLE=1 (checked by the bash wrappers). State folder:
DSC_WAIT_GUARD_DIR, default ~/.claude/blz-cache/wait-guard.
"""

from __future__ import annotations

import json
import os
import re
import sys
import tempfile
import time

ARM_WINDOW_SECONDS = 30 * 60
WRAP_SECONDS = 540
WRAP_TOOL_TIMEOUT_MS = 600000
SHELL_TOOLS = ("Bash", "PowerShell")
MONITOR_TOOL = "Monitor"
PASSIVE_TOOLS = frozenset({
    "Read", "Grep", "Glob", "LS", "ToolSearch", "TaskOutput", "BashOutput", "TaskGet",
    "TaskList", "TodoWrite", "Skill", "ScheduleWakeup", "ListAgents", "ReadNotifications",
})
PEEK_PROGRAMS = frozenset({
    "tail", "cat", "head", "grep", "wc", "ls", "ps", "pgrep", "jobs", "echo", "stat", "date",
    "get-content", "select-string", "get-item", "get-childitem", "get-process", "test-path",
    "write-output", "gc", "dir", "type", "findstr",
})
QUIET_CONTEXT = (
    "This command is still running in the background. Do not poll it: no Monitor, no sleep, "
    "no re-reading its output file. The tool result above says how its result reaches you. "
    "If it says you will be notified when it completes, end your turn now: no tool call, at "
    "most one short line of text, and do not write your final report yet. If it says the "
    "command is terminated when you give your final response, or that you must wait before "
    "you reply, wait once with one foreground command that has a time limit: "
    "timeout 540 bash -c 'until <done check>; do sleep 10; done' (tool timeout 600000)."
)
ARMED_REASON = (
    "A command of yours is running in the background, so this check is a wasted turn. If its "
    "tool result said you will be notified when it completes, end your turn now with no tool "
    "call. Only if it said the command is terminated at your final response, or that you must "
    "wait before you reply, wait once with a time limit: "
    "timeout 540 bash -c 'until <done check>; do sleep 10; done' (tool timeout 600000)."
)
UNBOUNDED_REASON = (
    "This wait has no time limit and would hang forever if the condition never comes. Give it "
    "one: timeout 540 bash -c '<your loop>' (tool timeout 600000). A timeout then tells you it "
    "is stuck."
)
WRAP_CONTEXT = (
    "The wait loop of this command was wrapped in timeout 540 bash -c '<loop>' (the tool max is "
    "600 s); any other statement of the command runs unchanged. Exit 124 from the loop means it timed out."
)
WRAP_WHOLE_CONTEXT = (
    "This command was wrapped whole in timeout 540 bash -c '<command>' (the tool max is 600 s), "
    "because its wait loop could not be split out safely. Exit 124 means it timed out; cd/export "
    "inside no longer carry over to later commands."
)
PS_UNBOUNDED_REASON = (
    "This wait has no time limit and would hang forever if the condition never comes. Give it "
    "a deadline in the loop condition; a wait that ends at its deadline tells you it is stuck. "
    "Example: $deadline = (Get-Date).AddMinutes(9); while (-not (Test-Path done.txt) -and "
    "(Get-Date) -lt $deadline) { Start-Sleep -Seconds 10 }"
)
RULE_ARMED = "armed-wait"
RULE_UNBOUNDED_BASH = "unbounded-bash"
RULE_UNBOUNDED_PS = "unbounded-ps"

_HEREDOC_RE = re.compile(r"(?<!<)<<(-?)\s*(['\"]?)([A-Za-z_][A-Za-z0-9_]*)\2")
_HERE_OPEN_RE = re.compile(r"@(['\"])\s*$")
_CMD = (
    r"(?:^|(?<=[;&|({}\n`!])|(?<=\bdo\s)|(?<=\bthen\s)|(?<=\belse\s)|(?<=\btime\s)"
    r"|(?<=\bnohup\s)|(?<=\bexec\s))[ \t]*"
)
_SLEEP_RE = re.compile(_CMD + r"(?:sleep|Start-Sleep)(?![\w-])", re.IGNORECASE)
_WAIT_RE = re.compile(_CMD + r"wait(?=[\s;&|)`]|$)")
_LOOP_RE = re.compile(_CMD + r"(?:until|while)(?![\w-])")
_TAIL_F_RE = re.compile(_CMD + r"tail\b[^;&|\n]*?(?:\s-[A-Za-z]*f[A-Za-z]*\b|--follow\b)")
_TIMEOUT_RE = re.compile(r"(?<![\w-])timeout\s+[\d.]+[smhd]?(?![\w-])")
_TIMEOUT_PREFIX_RE = re.compile(r"(?<![\w-])(timeout(?:\s+-\S+)*\s+[\d.]+[smhd]?)[ \t]+(?=\S)")
_FOR_RE = re.compile(_CMD + r"for(?![\w-])")
_PS_LOOP_RE = re.compile(_CMD + r"(?:while\s*\(|do\s*\{)", re.IGNORECASE)
_PS_FOR_RE = re.compile(_CMD + r"(?:for|foreach)(?![\w-])", re.IGNORECASE)
_PS_BOUND_RE = re.compile(
    r"Get-Date|Stopwatch|AddSeconds|AddMinutes|AddHours|\d+\s*\.\.\s*\d+|-Timeout\b|\+\+|\+=",
    re.IGNORECASE,
)
_SHELL_C_RE = re.compile(
    r"(?:^|[\s;&|(])(?:\S*[/\\])?(?:ba|z|da|k)?sh(?:\.exe)?(?:\s+-[A-Za-z]+)*?\s+-[A-Za-z]*c\s*$"
)
_PWSH_C_RE = re.compile(
    r"(?:^|[\s;&|(])(?:\S*[/\\])?(?:pwsh|powershell)(?:\.exe)?(?:\s+-\S+)*?\s+-(?:c|command)\s*$",
    re.IGNORECASE,
)
_PATH_RE = re.compile(r"[^\s;&|()<>{}'\"`]*[/\\][^\s;&|()<>{}'\"`]*")


def strip_heredocs(text: str) -> str:
    """``text`` without the bodies of its here-documents and here-strings."""
    kept: list[str] = []
    terminator: str | None = None
    strip_tabs = False
    closer = ""
    for line in text.split("\n"):
        if terminator is not None:
            probe = line.lstrip("\t") if strip_tabs else line
            if probe.strip() == terminator:
                terminator = None
            continue
        if closer:
            if line.strip().startswith(closer):
                closer = ""
            continue
        kept.append(line)
        match = _HEREDOC_RE.search(line)
        if match:
            terminator = match.group(3)
            strip_tabs = match.group(1) == "-"
            continue
        opener = _HERE_OPEN_RE.search(line)
        if opener:
            closer = opener.group(1) + "@"
    return "\n".join(kept)


def _quote_end(tool: str, text: str, start: int) -> int:
    """Index of the quote that closes the one at *start*, or -1 when it is never closed."""
    quote = text[start]
    i = start + 1
    n = len(text)
    while i < n:
        c = text[i]
        if tool == "PowerShell":
            if quote == '"' and c == "`":
                i += 2
                continue
            if c == quote:
                if i + 1 < n and text[i + 1] == quote:
                    i += 2
                    continue
                return i
        else:
            if quote == '"' and c == "\\":
                i += 2
                continue
            if c == quote:
                return i
        i += 1
    return -1


def strip_quotes(tool: str, text: str) -> str:
    """``text`` with every quoted string emptied, except the script of ``bash -c``/``pwsh -c``,
    which is kept as commands inside parentheses."""
    out: list[str] = []
    i = 0
    n = len(text)
    escape = "`" if tool == "PowerShell" else "\\"
    while i < n:
        c = text[i]
        if c == escape:
            out.append(text[i:i + 2])
            i += 2
            continue
        if c in "'\"":
            end = _quote_end(tool, text, i)
            if end < 0:
                out.append(c + c)
                break
            inner = text[i + 1:end]
            before = "".join(out[-120:])
            if _SHELL_C_RE.search(before):
                out.append("(" + strip_quotes("Bash", inner) + ")")
            elif _PWSH_C_RE.search(before):
                out.append("(" + strip_quotes("PowerShell", inner) + ")")
            else:
                out.append(c + c)
            i = end + 1
            continue
        out.append(c)
        i += 1
    return "".join(out)


def _last_part(match: re.Match) -> str:
    parts = [p for p in re.split(r"[/\\]", match.group(0)) if p]
    return parts[-1] if parts else " "


def command_text(command: str, tool: str = "Bash") -> str:
    """The command with only its command words left to match: no here-document bodies, no
    quoted strings, path-like tokens cut to their last part, and ``timeout <n>`` split from the
    command it bounds."""
    body = strip_heredocs(command)
    body = strip_quotes(tool, body)
    body = _PATH_RE.sub(_last_part, body)
    return _TIMEOUT_PREFIX_RE.sub(r"\1 ; ", body)


def _words_text(command: str) -> str:
    """Like :func:`command_text`, but ``timeout <n>`` stays joined to the command it bounds."""
    return _PATH_RE.sub(_last_part, strip_quotes("Bash", strip_heredocs(command)))


_LOOP_WORD_RE = re.compile(_CMD + r"(while|until|for|select|done)(?![\w-])")
_TIMEOUT_CMD_RE = re.compile(r"(?<![\w-])timeout(?:\s+-\S+)*\s+[\d.]+[smhd]?(?![\w-])")


def _loop_end(body: str, start: int) -> int:
    """The end of the loop that starts at *start* in *body*: just after its matching ``done``."""
    depth = 0
    for match in _LOOP_WORD_RE.finditer(body, start):
        depth += -1 if match.group(1) == "done" else 1
        if depth == 0:
            return match.end()
    return len(body)


def _wait_loops(body: str):
    """The while/until loops of *body* that sleep inside their own body."""
    for loop in _LOOP_RE.finditer(body):
        if _SLEEP_RE.search(body, loop.start(), _loop_end(body, loop.start())):
            yield loop


def _timeout_bounds(body: str, start: int) -> bool:
    """A ``timeout <n>`` before *start* runs the statement that holds *start*: no top-level
    ; & | or newline between them, and no group closed that the timeout sits in."""
    for match in _TIMEOUT_CMD_RE.finditer(body, 0, start):
        depth = 0
        bound_here = True
        for c in body[match.end():start]:
            if c in "({":
                depth += 1
            elif c in ")}":
                depth -= 1
                if depth < 0:
                    bound_here = False
                    break
            elif depth == 0 and c in ";&|\n":
                bound_here = False
                break
        if bound_here:
            return True
    return False


def maybe_wait(command: str, tool: str = "Bash") -> bool:
    """Cheap pre-check: does the command run any wait word at all."""
    body = command_text(command, tool)
    return bool(
        _SLEEP_RE.search(body)
        or _WAIT_RE.search(body)
        or _LOOP_RE.search(body)
        or _TAIL_F_RE.search(body)
    )


def is_unbounded(tool: str, command: str) -> bool:
    """A wait loop, or tail -f, that no timeout bounds."""
    if tool == "Bash":
        body = _words_text(command)
        starts = [m.start() for m in _wait_loops(body)]
        starts += [m.start() for m in _TAIL_F_RE.finditer(body)]
        return any(not _timeout_bounds(body, start) for start in starts)
    body = command_text(command, tool)
    if tool == "PowerShell":
        loop = _PS_LOOP_RE.search(body)
        return bool(
            loop
            and _SLEEP_RE.search(body, loop.start())
            and not _PS_FOR_RE.search(body)
            and not _PS_BOUND_RE.search(body)
        )
    return False


def is_bounded_wait(tool: str, command: str) -> bool:
    """A wait that carries its own time limit."""
    if tool == "Bash":
        body = _words_text(command)
        if any(_SLEEP_RE.search(body, m.start(), _loop_end(body, m.start()))
               for m in _FOR_RE.finditer(body)):
            return True
        loops = list(_wait_loops(body))
        return bool(loops) and all(_timeout_bounds(body, m.start()) for m in loops)
    body = command_text(command, tool)
    if tool == "PowerShell":
        starts = [m.start() for m in (_PS_LOOP_RE.search(body), _PS_FOR_RE.search(body)) if m]
        if not starts:
            return False
        if not _SLEEP_RE.search(body, min(starts)):
            return False
        return bool(_PS_FOR_RE.search(body) or _PS_BOUND_RE.search(body))
    return False


_OPEN_WORDS = frozenset({"while", "until", "for", "select", "if", "case"})
_CLOSE_WORDS = frozenset({"done", "fi", "esac"})
_LEAD_WORDS = frozenset({"do", "then", "else", "elif", "!", "time", "{"})
_STATE_AT = r"(?:^|[;&|(){}\n]|\b(?:then|do|else|while|until|if)\s)[ \t]*"
_STATE_RE = re.compile(
    r"(?:^|[\s;&|(){}])[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?="
    r"|(?:^|[\s;&|(){}])function\s|[A-Za-z_][A-Za-z0-9_-]*\s*\(\s*\)\s*\{"
    r"|" + _STATE_AT + r"(?:source|\.|set|shopt|alias|declare|typeset|local|readonly|read"
    r"|readarray|mapfile|getopts|unset|trap|ulimit|umask)(?=\s|$)"
)
_CARRY_RE = re.compile(_STATE_AT + r"(?:cd|pushd|popd|export)(?=\s|$)")
_SHARED_RE = re.compile(
    r"\$(?:[!?$]|\{[!?$#]?\})"
    r"|(?:^|[\s;&|(){}!`])(?:jobs|wait|fg|bg|disown)(?=[\s;&|)}`]|$)"
    r"|(?:^|\s)%[\d%+-]"
)
_SET_NAME_RE = re.compile(
    r"(?:^|[\s;&|(){}])([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?\+?="
    r"|(?:^|[\s;&|(){}])(?:export|declare|typeset|local|readonly|read|for)"
    r"((?:\s+-\S+)*(?:\s+[A-Za-z_][A-Za-z0-9_]*)+)"
)
_USE_NAME_RE = re.compile(r"\$\{?([A-Za-z_][A-Za-z0-9_]*)")


def _set_names(text: str) -> set[str]:
    """Names *text* assigns, exports or declares."""
    names: set[str] = set()
    for match in _SET_NAME_RE.finditer(text):
        if match.group(1):
            names.add(match.group(1))
        else:
            names.update(w for w in match.group(2).split() if not w.startswith("-"))
    return names


def _needs_shell_state(command: str, spans: list[tuple[int, int]], first: int, last: int) -> bool:
    """The wrapped statements read state of the calling shell a ``bash -c`` child lacks: $!, $?,
    $$, jobs, wait, fg/bg, %n, a background job started earlier, or a variable set earlier."""
    inside = command[spans[first][0]:spans[last][1]]
    if _SHARED_RE.search(inside):
        return True
    for a, b in spans[:first]:
        if command[b:b + 1] == "&" and command[b + 1:b + 2] != "&":
            return True
    used = set(_USE_NAME_RE.findall(inside))
    earlier = _set_names(strip_quotes("Bash", command[:spans[first][0]]))
    return bool(used & earlier)


def shell_quote(text: str) -> str:
    """*text* as one single-quoted shell word (each ' becomes '\\'')."""
    return "'" + text.replace("'", "'\\''") + "'"


def bound(script: str) -> str:
    """*script* run by ``bash -c`` under ``timeout 540``; nothing is fed on stdin."""
    return "timeout %d bash -c %s" % (WRAP_SECONDS, shell_quote(script))


def top_segments(command: str) -> list[tuple[int, int]] | None:
    """The spans of the top-level statements of a Bash *command* (split at ; && || & and
    newlines outside quotes, groups and compound commands), or None when the command cannot be
    split safely (here-documents, case, unclosed quotes or groups, command substitutions inside
    double quotes)."""
    if _HEREDOC_RE.search(command):
        return None
    spans: list[tuple[int, int]] = []
    start = 0
    depth = 0
    words = 0
    at_command = True
    i = 0
    n = len(command)
    while i < n:
        c = command[i]
        if c == "\\":
            i += 2
            at_command = False
            continue
        if c in "'\"`":
            end = _quote_end("Bash", command, i)
            if end < 0 or (c == '"' and ("$(" in command[i:end] or "`" in command[i:end])):
                return None
            i = end + 1
            at_command = False
            continue
        if c == "#" and (i == 0 or command[i - 1] in " \t\n;&|()"):
            while i < n and command[i] != "\n":
                i += 1
            continue
        if c in "({":
            depth += 1
            i += 1
            at_command = True
            continue
        if c in ")}":
            depth -= 1
            if depth < 0:
                return None
            i += 1
            at_command = False
            continue
        if depth == 0 and words == 0:
            sep = 0
            if c == "\n":
                sep = 1
            elif c == ";":
                sep = 2 if command[i + 1:i + 2] == ";" else 1
            elif c in "&|" and command[i + 1:i + 2] == c:
                sep = 2
            elif c == "&" and command[i - 1:i] not in (">", "<", "|") and command[i + 1:i + 2] != ">":
                sep = 1
            if sep:
                spans.append((start, i))
                i += sep
                start = i
                at_command = True
                continue
        if c in ";&|\n":
            i += 1
            at_command = True
            continue
        if c in " \t":
            i += 1
            continue
        match = re.match(r"[^\s;&|()<>'\"`\\]+", command[i:])
        if not match:
            i += 1
            at_command = False
            continue
        word = match.group(0)
        if at_command and word == "case":
            return None
        if at_command and word in _OPEN_WORDS:
            words += 1
        elif at_command and word in _CLOSE_WORDS:
            words -= 1
            if words < 0:
                return None
        at_command = word in _LEAD_WORDS or (at_command and word in _OPEN_WORDS and word != "for")
        i += len(word)
    if depth or words:
        return None
    spans.append((start, n))
    return [span for span in spans if command[span[0]:span[1]].strip()]


def wrap_command(command: str) -> tuple[str, bool]:
    """The Bash *command* with its unbounded wait under ``timeout 540 bash -c``, and whether the
    wait statements were split out (True) or the whole command was wrapped (False).

    Only the statements from the first to the last unbounded one are wrapped, the rest run
    unchanged, unless a statement before them sets shell state the wrapped part could need
    (variables, functions, set, source, read) or reads state only the calling shell has ($!, $?,
    $$, jobs, wait, fg/bg, %n, an earlier background job, an earlier variable), or the wrapped
    part sets state (or cd, export)
    a later statement could need: then the whole command is wrapped. A command that cannot be
    split safely is wrapped whole too."""
    whole = (bound(command.strip("\n")), False)
    spans = top_segments(command)
    if not spans:
        return whole
    hits = [k for k, (a, b) in enumerate(spans) if is_unbounded("Bash", command[a:b])]
    if not hits:
        return whole
    first, last = hits[0], hits[-1]
    before = [strip_quotes("Bash", command[a:b]) for a, b in spans[:first]]
    if any(_STATE_RE.search(text) for text in before):
        return whole
    if _needs_shell_state(command, spans, first, last):
        return whole
    inside = command[spans[first][0]:spans[last][1]]
    if last < len(spans) - 1:
        text = strip_quotes("Bash", inside)
        if _STATE_RE.search(text) or _CARRY_RE.search(text):
            return whole
    lead = len(inside) - len(inside.lstrip())
    trail = len(inside.rstrip())
    unit = inside[lead:trail]
    begin = spans[first][0] + lead
    end = spans[first][0] + trail
    return command[:begin] + bound(unit) + command[end:], True


def programs(command: str) -> list[str]:
    """Best-effort names of the programs a shell command runs; [] when unknown."""
    body = strip_heredocs(command)
    if "$(" in body or "`" in body:
        return []
    body = re.sub(r"\d*>&\d*|&>>?|\d*>>?\s*\S+|<\s*\S+", " ", body)
    names: list[str] = []
    for piece in re.split(r"\n|;|&|\|", body):
        piece = piece.strip()
        if piece[:1] in ("(", "{"):
            piece = piece[1:].strip()
        words = piece.split()
        while words and re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", words[0]):
            words.pop(0)
        if not words:
            continue
        name = words[0].strip("'\"")
        name = re.split(r"[/\\]", name)[-1]
        if name.lower().endswith(".exe"):
            name = name[:-4]
        name = name.lower()
        if name:
            names.append(name)
    return names


def is_peek(names: list[str] | None) -> bool:
    """Every program a shell command runs is a read-only peek program."""
    if not names:
        return False
    return all(name in PEEK_PROGRAMS for name in names)


def moved_to_background(tool_response: object) -> bool:
    """The PostToolUse response says the harness moved the command to the background."""
    data = tool_response
    if isinstance(data, str):
        try:
            data = json.loads(data)
        except ValueError:
            return False
    if not isinstance(data, dict):
        return False
    timed_out = data.get("timedOutAfterMs")
    return (
        bool(data.get("backgroundTaskId"))
        and data.get("backgroundedByUser") is not True
        and isinstance(timed_out, (int, float))
        and not isinstance(timed_out, bool)
    )


def agent_key(payload: dict) -> str | None:
    """The state key of the calling agent, or None when the payload names none."""
    raw = payload.get("agent_id") or payload.get("session_id")
    if not raw:
        return None
    return re.sub(r"[^A-Za-z0-9_-]", "_", str(raw))


def agent_name(payload: dict) -> str:
    """Short agent type of the caller (``bc-dev:al-developer`` -> ``al-developer``), or main."""
    raw = str(payload.get("agent_type") or "").split(":")[-1].strip()
    return raw or "main"


def _state_path(state_dir: str, key: str) -> str:
    return os.path.join(state_dir, key + ".json")


def arm(state_dir: str, key: str, now: float, prompt_id: str) -> None:
    """Arm the agent *key* at *now* for the current user prompt."""
    try:
        os.makedirs(state_dir, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=state_dir, suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump({"armed_at": now, "prompt_id": prompt_id or ""}, handle)
            os.replace(tmp, _state_path(state_dir, key))
        except BaseException:
            try:
                os.remove(tmp)
            except OSError:
                pass
            raise
    except (OSError, ValueError):
        pass


def disarm(state_dir: str, key: str) -> None:
    """Remove the armed state of the agent *key*."""
    try:
        os.remove(_state_path(state_dir, key))
    except OSError:
        pass


def is_armed(state_dir: str, key: str, now: float, prompt_id: str) -> bool:
    """Whether the agent *key* is armed. An expired or unreadable state is removed."""
    path = _state_path(state_dir, key)
    try:
        with open(path, encoding="utf-8") as handle:
            entry = json.load(handle)
        armed_at = entry["armed_at"]
        stored = entry.get("prompt_id") or ""
        if isinstance(armed_at, bool) or not isinstance(armed_at, (int, float)):
            raise ValueError("armed_at is not a number")
        armed = now - armed_at < ARM_WINDOW_SECONDS
        if stored and prompt_id and stored != prompt_id:
            armed = False
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        armed = False
    if not armed and os.path.exists(path):
        disarm(state_dir, key)
    return armed


def sweep(state_dir: str, now: float) -> None:
    """Delete the state files older than the arm window."""
    try:
        names = os.listdir(state_dir)
    except OSError:
        return
    for name in names:
        if not name.endswith(".json"):
            continue
        path = os.path.join(state_dir, name)
        try:
            if now - os.path.getmtime(path) > ARM_WINDOW_SECONDS:
                os.remove(path)
        except OSError:
            pass


def deny(reasons: list[str]) -> dict:
    return {"hookSpecificOutput": {
        "hookEventName": "PreToolUse",
        "permissionDecision": "deny",
        "permissionDecisionReason": " ".join(reasons),
    }}


def rewrite(tool_input: dict, command: str) -> dict:
    """The fix for an unbounded Bash wait: the same input, the command wrapped in a timeout."""
    updated = dict(tool_input)
    updated["command"], loop_only = wrap_command(command)
    updated["timeout"] = WRAP_TOOL_TIMEOUT_MS
    return {"hookSpecificOutput": {
        "hookEventName": "PreToolUse",
        "updatedInput": updated,
        "additionalContext": WRAP_CONTEXT if loop_only else WRAP_WHOLE_CONTEXT,
    }}


def decide(payload: dict, state_dir: str, now: float) -> tuple[dict | None, str, str]:
    """The hook output for one tool event, its decision (deny, fix or "") and its rule."""
    key = agent_key(payload)
    if not key:
        return None, "", ""
    event = payload.get("hook_event_name")
    tool = payload.get("tool_name")
    tool_input = payload.get("tool_input") or {}
    if not isinstance(tool_input, dict):
        tool_input = {}
    prompt_id = payload.get("prompt_id") or ""
    sweep(state_dir, now)

    if event == "PostToolUse":
        if (
            tool in SHELL_TOOLS
            and tool_input.get("run_in_background") is not True
            and moved_to_background(payload.get("tool_response"))
        ):
            arm(state_dir, key, now, prompt_id)
            return {"hookSpecificOutput": {
                "hookEventName": "PostToolUse",
                "additionalContext": QUIET_CONTEXT,
            }}, "", ""
        return None, "", ""

    if event != "PreToolUse":
        return None, "", ""

    armed = is_armed(state_dir, key, now, prompt_id)
    if tool == MONITOR_TOOL:
        if armed:
            return deny([ARMED_REASON]), "deny", RULE_ARMED
        return None, "", ""
    if tool in SHELL_TOOLS:
        command = tool_input.get("command")
        if not isinstance(command, str):
            return None, "", ""
        if not maybe_wait(command, tool):
            if armed and not is_peek(programs(command)):
                disarm(state_dir, key)
            return None, "", ""
        background = tool_input.get("run_in_background") is True
        unbounded = not background and is_unbounded(tool, command)
        if armed and not is_bounded_wait(tool, command):
            reasons = [ARMED_REASON]
            if unbounded:
                reasons.append(UNBOUNDED_REASON if tool == "Bash" else PS_UNBOUNDED_REASON)
            return deny(reasons), "deny", RULE_ARMED
        if not unbounded:
            return None, "", ""
        if tool == "Bash":
            return rewrite(tool_input, command), "fix", RULE_UNBOUNDED_BASH
        return deny([PS_UNBOUNDED_REASON]), "deny", RULE_UNBOUNDED_PS
    if tool in PASSIVE_TOOLS:
        return None, "", ""
    if armed:
        disarm(state_dir, key)
    return None, "", ""


def handle(payload: dict, state_dir: str, now: float) -> dict | None:
    """The JSON object the hook prints for one tool event, or None for silence."""
    return decide(payload, state_dir, now)[0]


def emit(decision: str, rule: str, payload: dict) -> None:
    """Send the telemetry event of one decision; silent when hook_event.py is missing."""
    if not decision or os.environ.get("DSC_WAIT_GUARD_NO_TELEMETRY") == "1":
        return
    try:
        sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "metrics"))
        from hook_event import emit_hook
        tool_input = payload.get("tool_input")
        input_chars = len(json.dumps(tool_input)) if tool_input is not None else 0
        emit_hook("wait-guard", decision, rule, agent_name(payload), input_chars)
    except Exception:
        pass


def main() -> int:
    if sys.argv[1:] != ["hook"]:
        sys.stderr.write("usage: python wait_guard.py hook\n")
        return 2
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    try:
        payload = json.loads(sys.stdin.buffer.read().decode("utf-8", errors="replace"))
    except ValueError:
        return 0
    if not isinstance(payload, dict):
        return 0
    state_dir = os.environ.get("DSC_WAIT_GUARD_DIR") or os.path.expanduser(
        os.path.join("~", ".claude", "blz-cache", "wait-guard"))
    try:
        result, decision, rule = decide(payload, state_dir, time.time())
    except Exception:
        return 0
    if result is not None:
        print(json.dumps(result))
        sys.stdout.flush()
    emit(decision, rule, payload)
    return 0


if __name__ == "__main__":
    sys.exit(main())
