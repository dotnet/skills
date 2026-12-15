#!/usr/bin/env python3
"""Spec guard: a spec specifies every part of its requirement, or asks the user about it.

The same file ships in bc-dev and blazor-dev; ``--plugin bc|blz`` selects the plugin's own
agents, workspace test, BC Issue check and telemetry hook names. Modes:

    spec_guard.py answers --plugin P   PostToolUse on AskUserQuestion, in an AL workspace (bc)
                                       or a .NET workspace (blz) only. Appends one JSON line per
                                       question to <git toplevel>/.dsc/answers.jsonl, ONE file
                                       shared by both plugins: {"ref": "A-<n>", "question",
                                       "answer", "ts", "session"}, n counting up across the
                                       shared file and the legacy .aldc/.blz files. The same
                                       session recording the same question and answer within
                                       120 s reuses that ref (both plugins' hooks fire on one
                                       AskUserQuestion). A mkdir lock guards read-number-append.
                                       The folder gets a ``*`` .gitignore.
    spec_guard.py write --plugin P     PreToolUse on Write/Edit/MultiEdit. answers.jsonl under
                                       .dsc/.aldc/.blz -> deny (only the answers hook writes it).
                                       *.spec.md, *.architecture.md, *.plan.md: lists the
                                       deferral wording the edit ADDS outside the exempt places
                                       and, on a new-format spec, the rows a conductor launch
                                       would be denied for (additionalContext only).
    spec_guard.py shell --plugin P     PreToolUse on Bash/PowerShell: a command that writes an
                                       answers.jsonl under .dsc/.aldc/.blz is denied.
    spec_guard.py gate --plugin P      PreToolUse on Task/Agent, for this plugin's own agents
                                       only (bc: al-conductor, al-developer; blz: blazor-conductor,
                                       blazor-developer). A conductor launch, or a developer
                                       launch whose prompt names a *.spec.md, is denied while a
                                       new-format spec has an unanswered Open Questions row, an
                                       Excluded row whose answer ref is not a recorded "exclude"
                                       answer about that part, or an empty coverage cell. An
                                       old-format spec (no Requirement coverage heading) passes,
                                       with a migrate note once per spec per session. Several
                                       candidate specs and none named -> ask. Internal error ->
                                       ask, never a silent allow.
    spec_guard.py check SPEC [--plugin P]
                                       prints the gate's findings for one spec (manual use).

Spec contract (written by the spec templates):
    ``**Branch:** `<branch>``` and ``**Source:** ...`` header lines; ``### Excluded by the user``
    table ``| Part | Reason | Answer ref |``; ``## 1b. Requirement coverage`` table
    ``| Requirement (from Source) | Covered by |`` (its heading marks the new format); an Open
    Questions heading with the table ``| ID | Question | Why it matters | Answer | Answer ref |``;
    answer refs ``A-<n>``, question IDs ``Q-<nn>``. Specs live in requirements/{req}/ or
    requirements/in-progress/{req}/ as {req}.spec.md.

Exempt from the deferral wording check: the Excluded-by-the-user table, the Open Questions
table, a ``## Rules`` section, inline code spans, a phrase quoted on its own ("TBD"),
ObsoleteState/ObsoleteReason/ObsoleteTag lines, ``later wave``, ``backlog`` on a line citing
an answer ref (``A-<n>`` or the ``A-<n>`` placeholder), ``had to be decided``, and v2 inside a
path, URL or API/package version. ``later`` counts only in a deferral phrase (later
version/phase/release/iteration/stage, "in a later ...", "for later", "comes later").

Contract: decision JSON on stdout, exit 0; nothing to say -> prints nothing. Kill switches:
ALDC_SPEC_GUARD_DISABLE=1 (bc), BLZ_SPEC_GUARD_DISABLE=1 (blz).
Telemetry: tools/metrics/hook_event.py emit_hook(), when present; SPEC_GUARD_NO_METRICS=1 skips.
State (old-format note once per session): $SPEC_GUARD_STATE_DIR, default ~/.claude/dsc-spec-guard.
Self-test: python tools/spec-guard/test_spec_guard.py
"""

import calendar
import glob
import hashlib
import json
import os
import re
import subprocess
import sys
import time
from collections import Counter

HERE = os.path.dirname(os.path.abspath(__file__))

ANSWERS_DIR = ".dsc"
LEGACY_DIRS = (".aldc", ".blz")
DEDUPE_SECONDS = 120

PLUGINS = {
    "bc": {
        "disable": "ALDC_SPEC_GUARD_DISABLE",
        "agents": ("al-conductor", "al-developer"),
        "conductor": "al-conductor",
        "bc_issue": True,
        "gate_hook": "issue-run-guard",
        "prefix": "ALDC spec",
        "ws": ("app.json",),
        "ws_env": "ALDC_ASSUME_AL_WS",
        "spec_cmd": "/bc-dev:al-spec-create",
    },
    "blz": {
        "disable": "BLZ_SPEC_GUARD_DISABLE",
        "agents": ("blazor-conductor", "blazor-developer"),
        "conductor": "blazor-conductor",
        "bc_issue": False,
        "gate_hook": "spec-guard",
        "prefix": "Blazor spec",
        "ws": ("*.sln", "*.slnx", "*.csproj", "*.fsproj"),
        "ws_env": "BLZ_ASSUME_DOTNET_WS",
        "spec_cmd": "/blazor-dev:blazor-spec-create",
    },
}

SPEC_SUFFIXES = (".spec.md", ".architecture.md", ".plan.md")
ANSWERS_PATH_RE = re.compile(r"(?:^|[\\/])\.(?:dsc|aldc|blz)[\\/]+answers\.jsonl$", re.IGNORECASE)

FORBIDDEN = [
    r"phase 2", r"phase two", r"(?<![/.@=])v2(?![.,]\d|/)", r"version 2(?![.,]\d)",
    r"future versions?", r"(?:later|next) (?:versions?|phases?|releases?|iterations?|stages?)",
    r"in a later (?!waves?\b)[^\W\d_]+", r"for later", r"(?:comes?|coming|handled|added|done|implemented|addressed|deferred) later",
    r"follow-ups?", r"follow ups?", r"out of scope",
    r"not in scope", r"mvp", r"nice to have", r"nice-to-have", r"future enhancements?",
    r"backlog", r"tbd", r"to be decided",
    r"fase 2", r"fase due", r"fuori scope", r"fuori perimetro", r"non in perimetro",
    r"in seguito", r"successivamente", r"versione successiva", r"prossima versione",
    r"sviluppi futuri", r"da definire",
]
FORBIDDEN_RE = re.compile(
    r"(?<![\w-])(" + "|".join(p.replace(" ", r"[ \t]+") for p in FORBIDDEN) + r")(?![\w-])",
    re.IGNORECASE,
)
OBSOLETE_RE = re.compile(r"Obsolete(State|Reason|Tag)", re.IGNORECASE)
CODE_SPAN_RE = re.compile(r"(`+)(?:(?!\1).)+?\1")
RULES_H = re.compile(r"(?:\d+[a-z]?\.\s*)?rules\s*$", re.IGNORECASE)
LINE_REF_RE = re.compile(r"\bA-(?:\d+|<n>)", re.IGNORECASE)
DECIDED_BEFORE_RE = re.compile(r"\b(?:had|has|have|was|were|is|are|needed|needs|need)\s+$", re.IGNORECASE)
API_BEFORE_RE = re.compile(r"\b(?:api|package|nuget|sdk|net|dotnet)\s*$", re.IGNORECASE)
QUOTES_OPEN = "\"'\u201c\u2018\u00ab"
QUOTES_CLOSE = "\"'\u201d\u2019\u00bb"

HEADING_RE = re.compile(r"^(#{1,6})\s+(.*?)\s*#*\s*$")
EXCLUDED_H = re.compile(r"excluded by the user", re.IGNORECASE)
COVERAGE_H = re.compile(r"^1b\b|requirement coverage", re.IGNORECASE)
NEW_FORMAT_H = re.compile(r"requirement coverage", re.IGNORECASE)
QUESTIONS_H = re.compile(r"open questions", re.IGNORECASE)
REF_RE = re.compile(r"\bA-(\d+)\b")
EMPTY_CELL = {"", "-", "--", "—", "–", "?", "tbd", "todo", "n/a", "na", "pending", "open",
              "da definire", "<answer>", "<ref>", "..."}
NONE_ROW = {"", "-", "—", "–", "none", "nessuna", "nessuno", "n/a"}

EXCLUDE_RE = re.compile(
    r"\b(?:exclude[ds]?|excluding|leav(?:e|ing)\s+(?:\w+\s+){0,4}out|left\s+(?:\w+\s+){0,2}out|"
    r"(?:is\s+|be\s+)?not\s+(?:a\s+)?part\s+of|out\s+of\s+(?:this\s+|the\s+)?(?:requirement|scope|work)|"
    r"skip(?:ped|s|ping)?|not\s+now|not\s+needed|not\s+required|not\s+included|later|"
    r"(?:do\s+not|don'?t|does\s+not|doesn'?t|not|never|no\s+need\s+to)\s+(?:include|keep|need|support|add|implement)\w*|"
    r"drop(?:ped|s)?|remove\s+it|"
    r"esclud\w*|esclus[oaie]|lascia\w*\s+(?:\w+\s+){0,3}fuori|"
    r"non\s+(?:includ\w*|inclus[oaie]|serve|servono|necessari\w*|mantener\w*|mantieni\w*|tener\w*|tieni\w*|"
    r"fa\s+parte|far\s+parte|farne\s+parte|supportar\w*|aggiung\w*|ora|adesso|implementar\w*)|"
    r"salta\w*|rimand\w*|pi[uù]\s+avanti|in\s+seguito)\b",
    re.IGNORECASE,
)
INCLUDE_RE = re.compile(
    r"\b(?:include[ds]?|including|keep|kept|(?:must\s+)?be\s+part\s+of|part\s+of\s+this|in\s+scope|"
    r"support(?:ed|s)?|implement\w*|need(?:ed|s)?|required|necessary|add(?:ed)?|"
    r"includ\w*|inclus[oaie]|mantien\w*|mantener\w*|tieni\w*|teniamo|tener\w*|fa\s+parte|far\s+parte|"
    r"farne\s+parte|supportar\w*|serve|servono|necessari\w*|aggiung\w*|implementa\w*)\b",
    re.IGNORECASE,
)
YES_NO_RE = re.compile(r"^\W*(?:(yes|yeah|yep|yup|sure|ok|okay|correct|s[iì]|certo|certamente|esatto|confermo)"
                       r"|(no|nope|nah))\b", re.IGNORECASE)

STOPWORDS = set("""
the and for with that this from into when then than they them their there what which while
will would should could must have has had been being does done each every only also more most
some such very just over under about after before other same both between through without
not are was were all any can may use used using user users part parts data work
della delle degli dello dalla dalle dagli nella nelle negli sulla sulle sugli alla alle agli
come anche sono essere viene quando dove ogni tutti tutte questo questa questi queste quello
quella perche' perche oppure senza dopo prima solo
""".split())


def _cell(text):
    return re.sub(r"\s+", " ", text.replace("`", "").replace("*", "")).strip()


def _is_empty(text):
    t = _cell(text).lower()
    return t in EMPTY_CELL or (t.startswith("<") and t.endswith(">"))


def _split_row(line):
    s = line.strip()
    if not s.startswith("|"):
        return None
    s = s[1:]
    if s.endswith("|"):
        s = s[:-1]
    return [c.strip() for c in re.split(r"(?<!\\)\|", s)]


def _is_separator(cells):
    return bool(cells) and all(re.fullmatch(r":?-{2,}:?", c.strip() or "x") for c in cells)


def is_new_format(text):
    """A spec written by the current templates: it has the Requirement coverage heading."""
    for line in (text or "").splitlines():
        m = HEADING_RE.match(line)
        if m and NEW_FORMAT_H.search(m.group(2)):
            return True
    return False


def sections(text):
    """Return [(kind, heading line index, [(line index, cells)], set of table line indexes)].

    kind is 'excluded', 'coverage' or 'questions'. The table rows are the data rows of the
    first table under the heading, before the next heading of the same or a higher level.
    """
    lines = text.splitlines()
    out = []
    i = 0
    while i < len(lines):
        m = HEADING_RE.match(lines[i])
        if not m:
            i += 1
            continue
        level, title = len(m.group(1)), m.group(2)
        kind = None
        if EXCLUDED_H.search(title):
            kind = "excluded"
        elif QUESTIONS_H.search(title):
            kind = "questions"
        elif COVERAGE_H.search(title):
            kind = "coverage"
        if not kind:
            i += 1
            continue
        rows, table_lines = [], set()
        j = i + 1
        seen_sep = False
        in_table = False
        while j < len(lines):
            hm = HEADING_RE.match(lines[j])
            if hm and len(hm.group(1)) <= level:
                break
            if hm and in_table:
                break
            cells = _split_row(lines[j])
            if cells is None:
                if in_table:
                    break
                j += 1
                continue
            in_table = True
            table_lines.add(j)
            if _is_separator(cells):
                seen_sep = True
            elif seen_sep:
                rows.append((j, cells))
            j += 1
        out.append((kind, i, rows, table_lines))
        i = j if j > i else i + 1
    return out


def _read_records(path):
    recs = []
    try:
        with open(path, encoding="utf-8", errors="replace") as handle:
            for line in handle:
                try:
                    rec = json.loads(line)
                except ValueError:
                    continue
                if isinstance(rec, dict) and REF_RE.fullmatch(str(rec.get("ref") or "")):
                    recs.append(rec)
    except OSError:
        pass
    return recs


def load_answers(paths):
    """ref -> [records]: a legacy .aldc and .blz file may both hold an A-1."""
    answers = {}
    for path in paths:
        for rec in _read_records(path):
            answers.setdefault(str(rec["ref"]), []).append(rec)
    return answers


def _words(text):
    found = set()
    for w in re.findall(r"[^\W\d_]{4,}", (text or "").lower()):
        if w in STOPWORDS:
            continue
        found.add(w[:5])
    return found


def _answer_value(rec):
    ans = rec.get("answer")
    if isinstance(ans, list):
        ans = " ".join(str(a) for a in ans)
    return str(ans or "")


def _answer_text(rec):
    return f"{rec.get('question') or ''} {_answer_value(rec)}"


def _polarity(text):
    """'exclude' / 'include' when the text names only one side, else None."""
    t = text or ""
    ex = bool(EXCLUDE_RE.search(t))
    inc = bool(INCLUDE_RE.search(EXCLUDE_RE.sub(" ", t)))
    if ex != inc:
        return "exclude" if ex else "include"
    return None


def decision(answer, question=""):
    """'exclude', 'include' or None (unclear) for a recorded answer (EN/IT).

    Words in the answer win (exclude / leave out / skip / escludi... vs include / keep /
    includi / mantieni...); a yes or no without them takes its meaning from the question: one
    that asks to include or support the part makes yes include and no exclude, one that asks
    to exclude or leave it out makes yes exclude and no include.
    """
    a = (answer or "").strip()
    if not a:
        return None
    if EXCLUDE_RE.search(a) or INCLUDE_RE.search(a):
        return _polarity(a)
    m = YES_NO_RE.match(a)
    if not m:
        return None
    q = _polarity(question)
    if q is None:
        return None
    yes = bool(m.group(1))
    return q if yes else ("include" if q == "exclude" else "exclude")


def is_exclusion(answer, question=""):
    """The chosen answer says to leave the part out (EN/IT)."""
    return decision(answer, question) == "exclude"


def findings(text, answers, plugin, is_spec=True):
    """Return a list of (rule, message) a conductor launch would be denied for.

    Old-format specs (no Requirement coverage heading) report only the BC Issue line.
    """
    result = []
    new_format = is_new_format(text)
    for kind, _h, rows, _t in (sections(text) if new_format else []):
        for ln, cells in rows:
            if kind == "questions":
                qid = _cell(cells[0]) if cells else ""
                question = _cell(cells[1]) if len(cells) > 1 else ""
                if qid.lower() in NONE_ROW and question.lower() in NONE_ROW:
                    continue
                label = qid or f"line {ln + 1}"
                answer = cells[3] if len(cells) > 3 else ""
                refcell = cells[4] if len(cells) > 4 else ""
                if _is_empty(answer):
                    result.append(("open-questions", f"Open Questions {label} ({question[:60]}) has no answer"))
                    continue
                refs = REF_RE.findall(refcell) or REF_RE.findall(answer)
                if not refs:
                    result.append(("bad-answer-ref", f"Open Questions {label} cites no answer ref (A-<n>)"))
                elif not any(f"A-{r}" in answers for r in refs):
                    result.append(("bad-answer-ref", f"Open Questions {label} cites A-{refs[0]}, which is not a recorded answer"))
            elif kind == "excluded":
                part = _cell(cells[0]) if cells else ""
                if part.lower() in NONE_ROW:
                    continue
                refcell = cells[2] if len(cells) > 2 else ""
                refs = REF_RE.findall(refcell) or REF_RE.findall(" ".join(cells[1:]))
                if not refs:
                    result.append(("bad-answer-ref", f"Excluded '{part[:60]}' has no answer ref (A-<n>)"))
                    continue
                recs = [rec for r in refs for rec in answers.get(f"A-{r}", [])]
                if not recs:
                    result.append(("bad-answer-ref", f"Excluded '{part[:60]}' cites A-{refs[0]}, which is not a recorded answer"))
                    continue
                pw = _words(part)
                about = [r for r in recs if not pw or pw & _words(_answer_text(r))]
                if not about:
                    result.append(("bad-answer-ref", f"Excluded '{part[:60]}': answer A-{refs[0]} is not about this part"))
                    continue
                verdicts = [decision(_answer_value(r), str(r.get("question") or "")) for r in about]
                if "exclude" in verdicts:
                    continue
                if "include" in verdicts:
                    result.append(("bad-answer-ref", f"Excluded '{part[:60]}': the user's answer A-{refs[0]} does not exclude it"))
                else:
                    result.append(("bad-answer-ref", f"Excluded '{part[:60]}': the recorded answer A-{refs[0]} does not clearly "
                                   "exclude this part; ask the user again with AskUserQuestion, options \"Include it\" / \"Exclude it\""))
            elif kind == "coverage":
                if not cells or all(not _cell(c) for c in cells):
                    continue
                req = _cell(cells[0])
                if len(cells) < 2 or any(_is_empty(c) for c in cells[:2]):
                    result.append(("empty-coverage", f"Requirement coverage row '{(req or 'line %d' % (ln + 1))[:60]}' has an empty cell"))
                    continue
                refs = REF_RE.findall(" ".join(cells[1:]))
                if refs and not any(f"A-{r}" in answers for r in refs):
                    result.append(("bad-answer-ref", f"Requirement coverage row '{req[:60]}' cites A-{refs[0]}, which is not a recorded answer"))
    if is_spec and PLUGINS[plugin]["bc_issue"]:
        if not re.search(r"^\*\*BC Issue:\*\*", text, re.MULTILINE):
            result.append(("no-bc-issue", "no **BC Issue:** header line"))
    return result


def _exempt_hit(prose, m, line):
    phrase = m.group(1).lower()
    start, end = m.start(1), m.end(1)
    if re.match(r"later[ \t]+waves?\b", prose[start:], re.IGNORECASE):
        return True
    if phrase.startswith("backlog") and LINE_REF_RE.search(line):
        return True
    if phrase.startswith("to") and DECIDED_BEFORE_RE.search(prose[:start]):
        return True
    if (phrase.startswith("v2") or phrase.startswith("version")) and API_BEFORE_RE.search(prose[:start]):
        return True
    if start > 0 and end < len(prose) and prose[start - 1] in QUOTES_OPEN and prose[end] in QUOTES_CLOSE:
        return True
    return False


def deferrals(old_text, new_text):
    """Forbidden phrases on lines the edit adds, outside the exempt places: [(line, phrase)]."""
    exempt = set()
    for _k, h, _rows, table_lines in sections(new_text):
        if _k in ("excluded", "questions"):
            exempt |= table_lines
    lines = new_text.splitlines()
    rules_level = None
    for idx, line in enumerate(lines):
        hm = HEADING_RE.match(line)
        if hm:
            level = len(hm.group(1))
            if rules_level is not None and level <= rules_level:
                rules_level = None
            if RULES_H.match(hm.group(2)):
                rules_level = level
        if rules_level is not None:
            exempt.add(idx)
    before = Counter(l.strip() for l in old_text.splitlines())
    hits = []
    for idx, line in enumerate(lines):
        key = line.strip()
        if before[key] > 0:
            before[key] -= 1
            continue
        if idx in exempt or OBSOLETE_RE.search(line):
            continue
        prose = CODE_SPAN_RE.sub(" ", line)
        for m in FORBIDDEN_RE.finditer(prose):
            if _exempt_hit(prose, m, line):
                continue
            hits.append((idx + 1, re.sub(r"\s+", " ", m.group(1))))
    return hits


def _read(path):
    try:
        with open(path, encoding="utf-8-sig", errors="replace", newline="") as handle:
            return handle.read()
    except OSError:
        return None


def _git_root(start):
    try:
        out = subprocess.run(["git", "rev-parse", "--show-toplevel"], cwd=start or None,
                             capture_output=True, text=True, timeout=5)
        if out.returncode == 0 and out.stdout.strip():
            return os.path.normpath(out.stdout.strip())
    except (OSError, subprocess.SubprocessError, ValueError):
        pass
    return None


def _root_of(start):
    if not start:
        return None
    d = start if os.path.isdir(start) else os.path.dirname(start)
    return _git_root(d) or (d if os.path.isdir(d) else None)


def answer_files(root):
    """Shared file first, then the legacy per-plugin files (read only)."""
    return [os.path.join(root, d, "answers.jsonl") for d in (ANSWERS_DIR,) + LEGACY_DIRS]


def answers_paths(plugin, *starts):
    paths = []
    for s in starts:
        root = _root_of(s)
        if root:
            for p in answer_files(root):
                if p not in paths:
                    paths.append(p)
    return paths


def is_workspace(plugin, *dirs):
    """AL workspace (bc) / .NET workspace (blz): a marker file in the folder or one level down."""
    for env in (PLUGINS[plugin]["ws_env"], "SPEC_GUARD_ASSUME_WS"):
        v = os.environ.get(env)
        if v == "1":
            return True
        if v == "0":
            return False
    for d in dirs:
        if not d or not os.path.isdir(d):
            continue
        for pat in PLUGINS[plugin]["ws"]:
            if glob.glob(os.path.join(glob.escape(d), pat)) or glob.glob(os.path.join(glob.escape(d), "*", pat)):
                return True
    return False


def _agent(event):
    a = str(event.get("agent_type") or "main")
    return a.split(":")[-1]


def emit(plugin, hook, decision, rule, agent, input_chars):
    if os.environ.get("SPEC_GUARD_NO_METRICS") == "1":
        return
    try:
        sys.path.insert(0, os.path.join(HERE, "..", "metrics"))
        import hook_event  # noqa: E402
        hook_event.emit_hook(hook, decision, rule, agent, input_chars)
    except Exception:
        pass


def _out(event_name, **fields):
    payload = {"hookEventName": event_name}
    payload.update(fields)
    print(json.dumps({"hookSpecificOutput": payload}))


def _load_event():
    try:
        ev = json.loads(sys.stdin.buffer.read().decode("utf-8", errors="replace") or "{}")
        return ev if isinstance(ev, dict) else {}
    except ValueError:
        return {}


def _apply_edit(current, old, new, replace_all):
    if old and old in current:
        return current.replace(old, new, -1 if replace_all else 1)
    return None


FORGED_REASON = ("{prefix} guard: answers.jsonl is written only by the AskUserQuestion answers "
                 "hook, so an answer ref A-<n> always stands for something the user chose. Ask the "
                 "user with AskUserQuestion instead; reading the file is fine.")


def write_hook(plugin):
    event = _load_event()
    tool = event.get("tool_name", "")
    params = event.get("tool_input") or {}
    path = str(params.get("file_path") or "")
    if tool not in ("Write", "Edit", "MultiEdit"):
        return 0
    if ANSWERS_PATH_RE.search(path):
        emit(plugin, "spec-guard", "deny", "forged-answers", _agent(event), len(json.dumps(params)))
        _out("PreToolUse", permissionDecision="deny",
             permissionDecisionReason=FORGED_REASON.format(prefix=PLUGINS[plugin]["prefix"]))
        return 0
    if not path.lower().endswith(SPEC_SUFFIXES):
        return 0
    current = _read(path) or ""
    if tool == "Write":
        new_text = params.get("content") or ""
        input_chars = len(new_text)
    elif tool == "Edit":
        new_text = _apply_edit(current, params.get("old_string") or "", params.get("new_string") or "",
                               params.get("replace_all"))
        input_chars = len(params.get("new_string") or "")
        if new_text is None:
            return 0
    else:
        new_text = current
        input_chars = 0
        for e in params.get("edits") or []:
            nxt = _apply_edit(new_text, e.get("old_string") or "", e.get("new_string") or "", e.get("replace_all"))
            if nxt is None:
                return 0
            new_text = nxt
            input_chars += len(e.get("new_string") or "")
    agent = _agent(event)
    parts = []
    hits = deferrals(current, new_text)
    if hits:
        shown = "; ".join(f"line {ln}: '{p}'" for ln, p in hits[:8])
        more = f" (+{len(hits) - 8} more)" if len(hits) > 8 else ""
        parts.append(
            f"{PLUGINS[plugin]['prefix']} check: your edit to {os.path.basename(path)} adds deferral "
            f"wording: {shown}{more}. The edit was saved. Every part connected to the requirement is "
            "specified now, not deferred: specify this part or turn it into an Open Question (Q-nn) "
            "for the user. Only the user can exclude a part, in the 'Excluded by the user' table "
            "with the answer ref (A-<n>) of their answer."
        )
        emit(plugin, "spec-guard", "warn", "deferral-wording", agent, input_chars)
    if path.lower().endswith(".spec.md"):
        answers = load_answers(answers_paths(plugin, event.get("cwd") or os.getcwd(), os.path.abspath(path)))
        found = findings(new_text, answers, plugin)
        if found:
            counts = Counter(r for r, _ in found)
            bits = []
            if counts["open-questions"]:
                bits.append(f"{counts['open-questions']} unanswered question(s)")
            if counts["bad-answer-ref"]:
                bits.append(f"{counts['bad-answer-ref']} row(s) without a recorded answer ref")
            if counts["empty-coverage"]:
                bits.append(f"{counts['empty-coverage']} requirement coverage row(s) with an empty cell")
            if counts["no-bc-issue"]:
                bits.append("no **BC Issue:** line")
            rows = "; ".join(m for _, m in found[:6])
            gated = set(counts) - {"no-bc-issue"}
            tail = ("A conductor launch will be denied until they are answered: ask them now "
                    "(AskUserQuestion), then write each answer and its A-<n> ref into the spec."
                    if gated else "Add it before the conductor run.")
            parts.append(f"{PLUGINS[plugin]['prefix']} status: spec has " + ", ".join(bits) + f" ({rows}). " + tail)
    if not parts:
        return 0
    _out("PreToolUse", additionalContext=" ".join(parts))
    return 0


SHELL_MENTION_RE = re.compile(r"(?<![\w-])\.(?:dsc|aldc|blz)\b", re.IGNORECASE)
_AJ = r"(?<![\w.-])answers\.jsonl"
SHELL_WRITE_RES = [
    re.compile(r">\|?\s*[\"']?[^;&|<>\n]*" + _AJ, re.IGNORECASE),
    re.compile(r"\btee\b[^;&|\n]*" + _AJ, re.IGNORECASE),
    re.compile(r"\bsed\b[^;&|\n]*(?:\s-[a-zA-Z]*i|--in-place)[^;&|\n]*" + _AJ, re.IGNORECASE),
    re.compile(r"\b(?:Out-File|Set-Content|Add-Content|Clear-Content|sc|ac|truncate|dd)\b[^;&|\n]*" + _AJ, re.IGNORECASE),
    re.compile(r"\[(?:System\.)?IO\.File\]::(?:Write|Append)", re.IGNORECASE),
    re.compile(r"-Destination\s+[\"']?[^;&|\n]*" + _AJ, re.IGNORECASE),
    re.compile(r"\b(?:cp|mv|copy|move|install|rsync|ln|Copy-Item|Move-Item|cpi|mi|xcopy|robocopy)\b"
               r"[^;&|\n]*" + _AJ + r"\s*[\"']?\s*(?:$|[;&|)\n])", re.IGNORECASE),
]
VAR_ASSIGN_RE = re.compile(r"(?:^|[\s;&|(])\$?[A-Za-z_]\w*\s*=\s*[^;&|\n]*" + _AJ, re.IGNORECASE)
WRITE_OP_RE = re.compile(
    r">|\btee\b|\bsed\b[^;&|\n]*(?:\s-[a-zA-Z]*i|--in-place)|\b(?:Out-File|Set-Content|Add-Content|"
    r"Clear-Content|truncate|dd|cp|mv|install|rsync|ln|Copy-Item|Move-Item|xcopy|robocopy)\b|"
    r"\[(?:System\.)?IO\.File\]::(?:Write|Append)", re.IGNORECASE)
SCRIPT_RE = re.compile(r"\b(?:python3?|py|node|deno|perl|ruby|pwsh|powershell)\b", re.IGNORECASE)
SCRIPT_WRITE_RE = re.compile(
    r"""open\s*\([^)]*,\s*\\?["'][^"']*[wax+]|\.write\s*\(|write_text|write_bytes|json\.dump\b|"""
    r"""(?:write|append)File(?:Sync)?|createWriteStream|(?:Write|Append)All(?:Text|Lines|Bytes)""",
    re.IGNORECASE)


def _repo_has_answers(cwd):
    root = _root_of(cwd) if cwd else None
    return bool(root) and any(os.path.isfile(p) for p in answer_files(root))


def writes_answers(command, cwd=None):
    """True when a shell command writes the answers.jsonl of .dsc/.aldc/.blz.

    The target is an answers.jsonl file and the command names .dsc/.aldc/.blz anywhere (a cd
    into the folder counts), or cwd's repository holds an answers file; a variable that holds
    an answers.jsonl path plus any write operator is denied too.
    """
    cmd = command or ""
    if "answers.jsonl" not in cmd.lower():
        return False
    if VAR_ASSIGN_RE.search(cmd) and (WRITE_OP_RE.search(cmd) or
                                      (SCRIPT_RE.search(cmd) and SCRIPT_WRITE_RE.search(cmd))):
        return True
    targets = any(r.search(cmd) for r in SHELL_WRITE_RES) or bool(SCRIPT_RE.search(cmd) and SCRIPT_WRITE_RE.search(cmd))
    if not targets:
        return False
    return bool(SHELL_MENTION_RE.search(cmd)) or _repo_has_answers(cwd)


def shell_hook(plugin):
    event = _load_event()
    params = event.get("tool_input") or {}
    if event.get("tool_name") not in ("Bash", "PowerShell"):
        return 0
    command = str(params.get("command") or "")
    if not writes_answers(command, event.get("cwd") or os.getcwd()):
        return 0
    emit(plugin, "spec-guard", "deny", "forged-answers", _agent(event), len(command))
    _out("PreToolUse", permissionDecision="deny",
         permissionDecisionReason=FORGED_REASON.format(prefix=PLUGINS[plugin]["prefix"]))
    return 0


def _short(text, n=50):
    t = re.sub(r"\s+", " ", text or "").strip()
    return t if len(t) <= n else t[: n - 1] + "…"


def _parse_answer_string(s):
    return dict(re.findall(r'"([^"]+)"\s*=\s*"([^"]*)"', s or ""))


def _collect(event):
    params = event.get("tool_input") or {}
    resp = event.get("tool_response")
    if isinstance(resp, str):
        try:
            resp = json.loads(resp)
        except ValueError:
            resp = {"_text": resp}
    if isinstance(resp, list):
        resp = {"_text": " ".join(str(x.get("text", x)) if isinstance(x, dict) else str(x) for x in resp)}
    resp = resp if isinstance(resp, dict) else {}
    questions = resp.get("questions") or params.get("questions") or []
    amap = {}
    for src in (params.get("answers"), resp.get("answers")):
        if isinstance(src, dict):
            amap.update({str(k): v for k, v in src.items()})
    if not amap and resp.get("_text"):
        amap = _parse_answer_string(resp["_text"])
    out = []
    for q in questions:
        if not isinstance(q, dict):
            continue
        text = str(q.get("question") or q.get("header") or "")
        ans = amap.get(text)
        if ans is None and q.get("header"):
            ans = amap.get(str(q.get("header")))
        if ans is None:
            continue
        out.append((text, ans))
    if not questions:
        out = list(amap.items())
    return out


def _lock(folder, wait=5.0, stale=10.0):
    lock = os.path.join(folder, ".answers.lock")
    deadline = time.time() + wait
    while True:
        try:
            os.mkdir(lock)
            return lock
        except FileExistsError:
            try:
                if time.time() - os.path.getmtime(lock) > stale:
                    os.rmdir(lock)
                    continue
            except OSError:
                pass
            if time.time() > deadline:
                return None
            time.sleep(0.05)
        except OSError:
            return None


def _epoch(ts):
    try:
        return calendar.timegm(time.strptime(str(ts), "%Y-%m-%dT%H:%M:%SZ"))
    except (ValueError, TypeError):
        return None


def answers_hook(plugin):
    event = _load_event()
    if event.get("tool_name") != "AskUserQuestion":
        return 0
    pairs = _collect(event)
    if not pairs:
        return 0
    cwd = event.get("cwd") or os.getcwd()
    root = _git_root(cwd) or cwd
    if not is_workspace(plugin, cwd, root):
        return 0
    folder = os.path.join(root, ANSWERS_DIR)
    session = str(event.get("session_id") or "")
    now = time.time()
    lock = None
    try:
        os.makedirs(folder, exist_ok=True)
        ignore = os.path.join(folder, ".gitignore")
        if not os.path.exists(ignore):
            with open(ignore, "w", encoding="utf-8", newline="\n") as handle:
                handle.write("*\n")
        lock = _lock(folder)
        path = os.path.join(folder, "answers.jsonl")
        last = 0
        for p in answer_files(root):
            for rec in _read_records(p):
                last = max(last, int(str(rec["ref"])[2:]))
        recent = [r for r in _read_records(path)
                  if str(r.get("session") or "") == session and session
                  and (_epoch(r.get("ts")) or 0) >= now - DEDUPE_SECONDS]
        ts = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now))
        recorded = []
        with open(path, "a", encoding="utf-8", newline="\n") as handle:
            for question, answer in pairs:
                same = [r for r in recent if r.get("question") == question and r.get("answer") == answer]
                if same:
                    recorded.append(f"{same[-1]['ref']} ({_short(question)})")
                    continue
                last += 1
                ref = f"A-{last}"
                rec = {"ref": ref, "question": question, "answer": answer, "ts": ts, "session": session}
                handle.write(json.dumps(rec, ensure_ascii=False) + "\n")
                recent.append(rec)
                recorded.append(f"{ref} ({_short(question)})")
    except OSError:
        return 0
    finally:
        if lock:
            try:
                os.rmdir(lock)
            except OSError:
                pass
    emit(plugin, "spec-guard", "warn", "recorded", _agent(event), 0)
    _out("PostToolUse", additionalContext=(
        "Recorded your answers as " + ", ".join(recorded) + ". Cite these refs in the spec: the "
        "Answer ref column of the Open Questions row, or of the 'Excluded by the user' row when "
        "the user excluded a part."))
    return 0


QUOTED_SPEC_RE = re.compile(r"""(["'`])([^"'`\r\n]*?\.spec\.md)\1""", re.IGNORECASE)
SPEC_END_RE = re.compile(r"\.spec\.md(?![\w.-])", re.IGNORECASE)
PATH_RE = SPEC_END_RE
TRIM = " \t([<{:;,@*\"'`"


def _resolve(cand, cwd):
    c = cand.strip().strip(TRIM).replace("\\\\", "\\")
    if not c:
        return None
    m = re.match(r"^/([a-zA-Z])/(.*)$", c)
    if m and os.name == "nt":
        c = f"{m.group(1)}:/{m.group(2)}"
    p = c if os.path.isabs(c) else os.path.join(cwd, c)
    return os.path.normpath(p) if os.path.isfile(p) else None


def named_specs(prompt, cwd):
    """[(as written, resolved path or None)] for every *.spec.md the prompt names.

    Quoted and backticked paths are taken whole; an unquoted path may contain spaces
    (C:/GitHub/DSC GROUP/...): the longest stretch of the line ending in .spec.md that is a
    file wins. C:/, /c/ and backslash forms are accepted.
    """
    text = prompt or ""
    out, taken = [], []
    for m in QUOTED_SPEC_RE.finditer(text):
        out.append((m.group(2).strip(), _resolve(m.group(2), cwd)))
        taken.append((m.start(), m.end()))
    for m in SPEC_END_RE.finditer(text):
        end = m.end()
        if any(a <= m.start() < b for a, b in taken):
            continue
        ls = max(text.rfind("\n", 0, m.start()) + 1, end - 400)
        seg = text[ls:end]
        starts = [0] + [i + 1 for i, ch in enumerate(seg) if ch in " \t([<{\"'`"]
        resolved = None
        for s in starts:
            resolved = _resolve(seg[s:], cwd)
            if resolved:
                break
        shown = re.split(r"[\s\"'`(\[<{]", seg)[-1].strip(TRIM) or seg.strip()
        out.append((shown if not resolved else seg[s:].strip(TRIM), resolved))
    return out


def _current_branch(cwd):
    try:
        out = subprocess.run(["git", "branch", "--show-current"], cwd=cwd, capture_output=True,
                             text=True, timeout=5)
        return out.stdout.strip() if out.returncode == 0 else ""
    except (OSError, subprocess.SubprocessError):
        return ""


def _find_specs(top):
    """{req}.spec.md in requirements/{req}/ or requirements/in-progress/{req}/."""
    found = []
    for root, dirs, files in os.walk(top):
        depth = os.path.relpath(root, top).count(os.sep)
        dirs[:] = [d for d in dirs if d not in ("node_modules", "bin", "obj", ".alpackages")
                   and not d.startswith(".")] if depth < 6 else []
        for f in files:
            if not f.lower().endswith(".spec.md"):
                continue
            parent = os.path.basename(root)
            grand = os.path.basename(os.path.dirname(root))
            great = os.path.basename(os.path.dirname(os.path.dirname(root)))
            if f[:-len(".spec.md")] != parent:
                continue
            if grand == "requirements" or (grand == "in-progress" and great == "requirements"):
                found.append(os.path.join(root, f))
    return sorted(found)


def locate_spec(prompt, cwd):
    """(spec, candidates, unresolved name).

    A spec the prompt names wins; a named spec that is not a file -> (None, [], name). Else the
    only spec, or the one whose **Branch:** is the checked-out branch; several and none
    selected -> (None, candidates, None).
    """
    named = named_specs(prompt, cwd)
    for _shown, path in named:
        if path:
            return path, [path], None
    if named:
        return None, [], named[0][0]
    top = _git_root(cwd) or cwd
    specs = _find_specs(top)
    if len(specs) == 1:
        return specs[0], specs, None
    if len(specs) > 1:
        branch = _current_branch(cwd)
        if branch:
            mine = [s for s in specs if f"**Branch:** `{branch}`" in (_read(s) or "")[:8000]]
            if len(mine) == 1:
                return mine[0], specs, None
        return None, specs, None
    return None, [], None


def _rel(path, cwd):
    try:
        if os.path.splitdrive(path)[0].lower() == os.path.splitdrive(cwd)[0].lower():
            return os.path.relpath(path, cwd).replace(os.sep, "/")
    except ValueError:
        pass
    return path.replace(os.sep, "/")


def _state_dir():
    return os.environ.get("SPEC_GUARD_STATE_DIR") or os.path.join(os.path.expanduser("~"), ".claude", "dsc-spec-guard")


def _first_time(session, spec):
    """True once per (session, spec path): later calls return False."""
    key = hashlib.sha1(f"{session}|{os.path.normcase(os.path.abspath(spec))}".encode("utf-8")).hexdigest()[:20]
    d = _state_dir()
    marker = os.path.join(d, f"old-{key}")
    try:
        os.makedirs(d, exist_ok=True)
        if os.path.exists(marker):
            return False
        with open(marker, "w") as handle:
            handle.write(str(int(time.time())))
    except OSError:
        pass
    return True


def _ask(plugin, event, rule, reason, chars):
    emit(plugin, PLUGINS[plugin]["gate_hook"], "ask", rule, _agent(event), chars)
    _out("PreToolUse", permissionDecision="ask", permissionDecisionReason=reason)
    return 0


def gate_hook(plugin, event):
    if event.get("tool_name") not in ("Task", "Agent"):
        return 0
    params = event.get("tool_input") or {}
    sub = str(params.get("subagent_type") or "").split(":")[-1]
    if sub not in PLUGINS[plugin]["agents"]:
        return 0
    prompt = str(params.get("prompt") or "")
    cwd = event.get("cwd") or os.getcwd()
    if sub != PLUGINS[plugin]["conductor"] and not SPEC_END_RE.search(prompt):
        return 0
    prefix = PLUGINS[plugin]["prefix"]
    spec, candidates, missing = locate_spec(prompt, cwd)
    if missing:
        return _ask(plugin, event, "spec-not-found",
                    f"{prefix} gate: the brief names {missing}, which is not a file from {cwd.replace(os.sep, '/')}. "
                    "Allow only if the launch should go ahead without the spec check; otherwise deny and "
                    "relaunch with the spec's full path.", len(prompt))
    if not spec:
        if len(candidates) > 1:
            listed = ", ".join(_rel(c, cwd) for c in candidates[:8])
            more = f" (+{len(candidates) - 8} more)" if len(candidates) > 8 else ""
            return _ask(plugin, event, "several-specs",
                        f"{prefix} gate: no spec named in the brief and none has this branch in its "
                        f"**Branch:** line; candidates: {listed}{more}. Allow only if this run needs no "
                        "spec check; otherwise deny and relaunch naming the spec path.", len(prompt))
        return 0
    text = _read(spec)
    if text is None:
        return _ask(plugin, event, "internal-error",
                    f"{prefix} gate: cannot read {_rel(spec, cwd)}. Decide whether the launch may go ahead.",
                    len(prompt))
    if not is_new_format(text):
        if _first_time(str(event.get("session_id") or ""), spec):
            emit(plugin, PLUGINS[plugin]["gate_hook"], "warn", "old-template", _agent(event), len(prompt))
            _out("PreToolUse", additionalContext=(
                f"{prefix} gate: {_rel(spec, cwd)} uses the old template (no Requirement coverage / "
                f"recorded answers). Migrate it with {PLUGINS[plugin]['spec_cmd']} before the next run."))
        return 0
    answers = load_answers(answers_paths(plugin, cwd, spec))
    found = [f for f in findings(text, answers, plugin, is_spec=True) if f[0] != "no-bc-issue"]
    if not found:
        return 0
    rows = "; ".join(m for _, m in found[:8])
    more = f" (+{len(found) - 8} more)" if len(found) > 8 else ""
    reason = (
        f"{prefix} gate: {_rel(spec, cwd)} is not complete: {rows}{more}. "
        "In the main thread, ask the user these with AskUserQuestion (the hook records each answer "
        "as A-<n>), write the answers and refs into the spec, fill every coverage cell, then launch "
        "again. Never invent a ref; only the user can exclude a part."
    )
    emit(plugin, PLUGINS[plugin]["gate_hook"], "deny", found[0][0], _agent(event), len(prompt))
    _out("PreToolUse", permissionDecision="deny", permissionDecisionReason=reason)
    return 0


def check(path, plugin):
    text = _read(path)
    if text is None:
        print(f"cannot read {path}")
        return 2
    answers = load_answers(answers_paths(plugin, os.getcwd(), os.path.abspath(path)))
    found = findings(text, answers, plugin)
    for rule, msg in found:
        print(f"{rule}: {msg}")
    for ln, phrase in deferrals("", text):
        print(f"deferral-wording: line {ln}: {phrase}")
    return 1 if found else 0


def main(argv):
    plugin = "bc"
    if "--plugin" in argv:
        i = argv.index("--plugin")
        plugin = argv[i + 1] if i + 1 < len(argv) and argv[i + 1] in PLUGINS else "bc"
        argv = argv[:i] + argv[i + 2:]
    if not argv:
        print(__doc__)
        return 0
    if os.environ.get(PLUGINS[plugin]["disable"]) == "1" and argv[0] != "check":
        return 0
    if argv[0] == "gate":
        event = {}
        try:
            event = _load_event()
            if os.environ.get("SPEC_GUARD_TEST_CRASH") == "1":
                raise RuntimeError("test crash")
            return gate_hook(plugin, event)
        except Exception as exc:
            return _ask(plugin, event if isinstance(event, dict) else {}, "internal-error",
                        f"{PLUGINS[plugin]['prefix']} gate: the spec check failed ({type(exc).__name__}). "
                        "Decide whether the launch may go ahead; the spec was not checked.", 0)
    try:
        if argv[0] == "answers":
            return answers_hook(plugin)
        if argv[0] == "write":
            return write_hook(plugin)
        if argv[0] == "shell":
            return shell_hook(plugin)
        if argv[0] == "check" and len(argv) > 1:
            return check(argv[1], plugin)
    except Exception:
        return 0
    print(__doc__)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
