#!/usr/bin/env python3
"""PreToolUse read-guard: turn whole-file reads of large source files into a ranged read + outline.

Modeled on Spotify's "shunt" plugin (bulk reads of big files routed to a cheap model): in a
.NET project, a `Read` with no offset/limit of a source file longer than BLZ_READ_MIN_LINES
(default 350) is REWRITTEN, not denied: the hook returns `updatedInput` = the same input plus
`offset: 1, limit: <threshold>` and `additionalContext` with the file's line count, the range
the agent got, an outline and the way to read more (offset/limit, or the blazor-file-reader agent). No
permissionDecision: the normal permission flow still runs.

A whole-file `cat`/`type`/`Get-Content` of one bare file path through Bash/PowerShell (the
anchored RE_SHELL_DUMP below; anything else is untouched) is rewritten the same way to
`head -n <threshold> "<file>"` (Bash) or `Get-Content -TotalCount <threshold> "<file>"`
(PowerShell), with the same context.

Up to blazor-dev 2.10 the guard denied the first two full reads of a file and let a third
through, and it bound only in projects that ran /blazor-dev:blazor-initialize. No project on the
team's machines had the marker, so it never fired: 0 BlzRead events in 103 sessions. It now
binds in an initialized project OR a .NET workspace (a solution or project file at the session
folder or one level down, as tools/hooks/lib.sh blz_is_dotnet_ws); a rewrite costs the agent
nothing, so the wider scope is safe. No counter and no state file.

Only real source inside the session's repository is rewritten: SOURCE_EXT below, in the git
top level of cwd (the folder holding `.git`, a worktree's `.git` file included; cwd itself when
it is no repository). Logs, JSON/YAML/XML, files outside the repository and the scratchpad are
never cut: `cat build.log` keeps the errors at its end.

Outline: tree-sitter for C# (outline.mjs, Node >= 20, assets in vendor/, provenance in
vendor/SOURCE): type, method, property -> start-end lines, at most 40, types and methods
first. Run with a hard timeout of TS_TIMEOUT seconds and cached per (path, mtime, size) in
<temp>/blz-read-guard. No Node, Node too old, an error or the timeout -> the regex outline
(class/record/method/@code -> line). Razor and .cshtml always use the regex outline (no
grammar). BLZ_READ_GUARD_NODE=none forces the fallback, a path picks the node binary.

Editing never needs a full read: Edit (and Write over an existing file) only requires that the
file was Read at all, and the ranged read the hook produces is enough.

Never guards: blazor-file-reader itself, files under the plugin root or any `.claude/` folder,
requirement documents (`requirements/`), the session scratchpad and Claude Code's temp folder
(`<temp>/claude/`, `/scratchpad/`), non-source files, files outside the repository, folders
that are no .NET project, small files.
Kill switch: BLZ_READ_GUARD_DISABLE=1. Every rewrite is counted as a BlzRead event
(`action=fixed`, `via=read|shell`, `agent=<short agent type|main>`) and as a hook event through
tools/metrics/hook_event.py when that helper is present (counts only, never a path).

Fails open: any error means "no change".
"""

from __future__ import annotations

import json
import os
import hashlib
import re
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
READER = "blazor-file-reader"
ENV = "BLZ"
METRIC_EVENT = "BlzRead"
SOURCE_EXT = {".cs", ".razor", ".cshtml", ".ts", ".js", ".sql", ".css"}
TS_LANGS = {".cs": "c_sharp"}
TS_TIMEOUT = 3.0
OUTLINE_SCRIPT = os.path.join(HERE, "outline.mjs")
CACHE_VERSION = "1"
RE_SHELL_DUMP = re.compile(
    r"^\s*(?:cat|type|Get-Content|gc)\s+(?:-Raw\s+)?([\"']?)([^|;&<>\"'`]+?)\1\s*$", re.I)
OUTLINE_MAX = 40
OUTLINE_SCAN_LINES = 20000

CS_MODS = (r"(?:public|private|protected|internal|static|sealed|abstract|partial|readonly|file|"
           r"virtual|override|async|new|extern|unsafe|required)")
RE_CS_TYPE = re.compile(rf"^\s*(?:{CS_MODS}\s+)*(?:class|record|struct|interface|enum)\s+\w")
RE_CS_METHOD = re.compile(
    rf"^\s*(?:{CS_MODS}\s+)+(?:[\w<>\[\],.?() ]+?\s+)?[A-Za-z_]\w*\s*(?:<[^>]*>)?\s*\(")
RE_CS_STATEMENT = re.compile(r"^\s*(?:return|new|await|throw|var)\b")
RE_RAZOR_BLOCK = re.compile(r"^\s*@(?:code|functions|page)\b")


def threshold() -> int:
    try:
        return max(50, int(os.environ.get(f"{ENV}_READ_MIN_LINES", "350")))
    except ValueError:
        return 350


MARKER = os.path.join(".claude", "rules", "csharp-guidelines.md")
DOTNET_EXT = (".sln", ".slnx", ".csproj", ".fsproj")


def is_blazor_project(cwd: str) -> bool:
    """True in a project that ran /blazor-dev:blazor-initialize (the rules marker at cwd or an
    ancestor, up to the repository root)."""
    d = os.path.abspath(cwd) if cwd else ""
    for _ in range(6):
        if not d:
            return False
        if os.path.isfile(os.path.join(d, MARKER)):
            return True
        if os.path.exists(os.path.join(d, ".git")):
            return False
        parent = os.path.dirname(d)
        if parent == d:
            return False
        d = parent
    return False


def is_dotnet_ws(cwd: str) -> bool:
    """A solution or project file at cwd or one level down, as blz_is_dotnet_ws in lib.sh."""
    if not cwd:
        return False
    try:
        for e in os.scandir(cwd):
            if e.is_file() and e.name.lower().endswith(DOTNET_EXT):
                return True
            if e.is_dir() and not e.name.startswith("."):
                try:
                    if any(f.lower().endswith(DOTNET_EXT) for f in os.listdir(e.path)):
                        return True
                except OSError:
                    pass
    except OSError:
        pass
    return False


def in_scope(cwd: str) -> bool:
    return is_blazor_project(cwd) or is_dotnet_ws(cwd)


def _norm(path: str) -> str:
    return path.replace("\\", "/").lower()


def scratch_roots() -> list[str]:
    """Folders that hold session scratch files, not source: Claude Code's temp folder
    (`<temp>/claude/`: the scratchpad and task outputs live under it) and any `/scratchpad/`."""
    roots = ["/appdata/local/temp/claude/", "/tmp/claude", "/scratchpad/"]
    for t in {tempfile.gettempdir(), os.path.realpath(tempfile.gettempdir())}:
        roots.append(_norm(t).rstrip("/") + "/claude/")
    return roots


def exempt(path: str) -> bool:
    p = _norm(path)
    root = _norm(os.environ.get("CLAUDE_PLUGIN_ROOT", "")).rstrip("/")
    if root and p.startswith(root + "/"):
        return True
    if "/.claude/" in p or p.startswith(".claude/") or "/requirements/" in p:
        return True
    return any(r in p for r in scratch_roots())


def is_source(path: str) -> bool:
    """Real source for this plugin; logs, JSON, YAML, XML and text are never cut."""
    return os.path.splitext(path)[1].lower() in SOURCE_EXT


def repo_root(cwd: str) -> str:
    """The git top level of cwd (the folder holding `.git`, dir or worktree file), else cwd."""
    start = os.path.realpath(os.path.abspath(cwd))
    d = start
    while True:
        if os.path.exists(os.path.join(d, ".git")):
            return d
        parent = os.path.dirname(d)
        if parent == d:
            return start
        d = parent


def in_repo(path: str, cwd: str) -> bool:
    root = os.path.normcase(repo_root(cwd)).rstrip("\\/")
    p = os.path.normcase(os.path.realpath(os.path.abspath(path)))
    return p.startswith(root + os.sep)


def count_lines(path: str, cap: int) -> tuple[int, int]:
    n = size = 0
    with open(path, "rb") as fh:
        while True:
            b = fh.read(1 << 16)
            if not b:
                break
            size += len(b)
            n += b.count(b"\n")
            if n > cap * 50:  # enough to decide; don't scan a 100 MB file
                break
    return n, size


RE_CS_TYPE_NAME = re.compile(r"\b(class|record|struct|interface|enum)\s+(\w+)")
RE_CS_METHOD_NAME = re.compile(r"([A-Za-z_]\w*)\s*(?:<[^>]*>)?\s*\(")


def _label(line: str, ext: str = "") -> str:
    """The name part of a regex outline entry: `class Foo`, `Load()`, `@code`."""
    s = re.sub(r"\s+", " ", line.strip()).rstrip("{;").strip()
    if not s.startswith("@"):
        t = RE_CS_TYPE_NAME.search(s)
        mm = RE_CS_METHOD_NAME.search(s)
        if t:
            return f"{t.group(1)} {t.group(2)}"
        if mm:
            return f"{mm.group(1)}()"
    return s if len(s) <= 60 else s[:57] + "..."


def classify(line: str, ext: str) -> int | None:
    """Rank of a regex outline entry (a lower rank survives the OUTLINE_MAX cut first), or None."""
    if ext in (".cs", ".razor", ".cshtml"):
        if RE_RAZOR_BLOCK.match(line) or RE_CS_TYPE.match(line):
            return 0
        if RE_CS_METHOD.match(line) and not RE_CS_STATEMENT.match(line):
            return 1
    return None


def regex_outline(path: str) -> list[tuple[str, int, int | None]]:
    """Fallback outline: up to OUTLINE_MAX (label, line, None) in file order, headers first."""
    ext = os.path.splitext(path)[1].lower()
    hits: list[tuple[int, int, str]] = []
    try:
        with open(path, encoding="utf-8-sig", errors="replace") as fh:
            for no, line in enumerate(fh, 1):
                if no > OUTLINE_SCAN_LINES:
                    break
                rank = classify(line, ext)
                if rank is not None:
                    hits.append((rank, no, _label(line, ext)))
    except OSError:
        return []
    kept = sorted(hits, key=lambda h: (h[0], h[1]))[:OUTLINE_MAX]
    return [(label, no, None) for _, no, label in sorted(kept, key=lambda h: h[1])]


def node_binary() -> str | None:
    """`{ENV}_READ_GUARD_NODE`: `none` = no node (forces the fallback), a path = that node;
    else node on PATH or in Program Files."""
    forced = os.environ.get(f"{ENV}_READ_GUARD_NODE", "").strip()
    if forced:
        return None if forced.lower() in ("none", "0", "off") else forced
    found = shutil.which("node")
    if found:
        return found
    for c in (os.path.join(os.environ.get("ProgramW6432", r"C:\Program Files"), "nodejs", "node.exe"),
              "/usr/local/bin/node", "/opt/homebrew/bin/node"):
        if os.path.isfile(c):
            return c
    return None


def cache_dir() -> str:
    return os.environ.get(f"{ENV}_READ_GUARD_CACHE") or os.path.join(
        tempfile.gettempdir(), f"{ENV.lower()}-read-guard")


def _cache_file(path: str) -> str:
    st = os.stat(path)
    key = f"{CACHE_VERSION}|{os.path.realpath(path)}|{st.st_mtime_ns}|{st.st_size}"
    return os.path.join(cache_dir(), hashlib.sha1(key.encode("utf-8", "replace")).hexdigest() + ".json")


def ts_outline(path: str) -> list[tuple[str, int, int | None]] | None:
    """Tree-sitter outline through outline.mjs, cached per (path, mtime, size); a failure or
    timeout is cached too, so the next read goes straight to the regex outline. None = fallback."""
    lang = TS_LANGS.get(os.path.splitext(path)[1].lower())
    node = node_binary() if lang else None
    if not lang or not node or not os.path.isfile(OUTLINE_SCRIPT):
        return None
    try:
        cf = _cache_file(path)
    except OSError:
        return None
    try:
        with open(cf, encoding="utf-8") as fh:
            cached = json.load(fh)
        return None if cached is None else [(str(a), int(b), int(c)) for a, b, c in cached]
    except (OSError, ValueError, TypeError):
        pass
    result = None
    try:
        cp = subprocess.run([node, OUTLINE_SCRIPT, lang, path], capture_output=True,
                            timeout=TS_TIMEOUT, stdin=subprocess.DEVNULL)
        if cp.returncode == 0:
            result = [[str(a), int(b), int(c)] for a, b, c in json.loads(cp.stdout)["entries"]]
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        result = None
    try:
        os.makedirs(cache_dir(), exist_ok=True)
        with open(cf, "w", encoding="utf-8") as fh:
            json.dump(result, fh)
    except OSError:
        pass
    return None if result is None else [(a, b, c) for a, b, c in result]


def outline(path: str) -> list[tuple[str, int, int | None]]:
    """(label, start, end) in file order: tree-sitter when available, else the regex outline
    (end None). At most OUTLINE_MAX entries."""
    ts = ts_outline(path)
    return ts if ts is not None else regex_outline(path)


def context(path: str, lines: int, limit: int) -> str:
    entries = outline(path)
    text = f"read-guard: {os.path.basename(path)} has {lines} lines; you got lines 1-{limit}."
    if entries:
        text += " Outline: " + "; ".join(
            f"{label} \u2192 {no}" + (f"-{end}" if end and end != no else "")
            for label, no, end in entries) + "."
    return text + (f" Read more with offset/limit, or ask {READER} for exact ranges. A ranged "
                   f"read is enough to Edit the file.")


def short_agent(payload: dict) -> str:
    return str(payload.get("agent_type", "") or "").split(":")[-1].strip() or "main"


def metric(event: str, pairs: list[str]) -> None:
    if os.environ.get(f"{ENV}_READ_GUARD_NO_METRICS"):
        return
    try:
        sys.path.insert(0, os.path.join(HERE, "..", "metrics"))
        import emit  # noqa: WPS433

        emit.main([event, *pairs])
    except Exception:
        pass


def hook_metric(rule: str, agent: str, input_chars: int) -> None:
    if os.environ.get(f"{ENV}_READ_GUARD_NO_METRICS"):
        return
    try:
        sys.path.insert(0, os.path.join(HERE, "..", "metrics"))
        from hook_event import emit_hook  # noqa: WPS433

        emit_hook("read-guard", "fix", rule, agent, input_chars)
    except Exception:
        pass


def shell_rewrite(tool: str, quote: str, raw: str, limit: int) -> str:
    q = quote or '"'
    if tool == "PowerShell":
        return f"Get-Content -TotalCount {limit} {q}{raw}{q}"
    return f"head -n {limit} {q}{raw}{q}"


def decide(payload: dict) -> dict | None:
    """Return a hookSpecificOutput rewrite (updatedInput + additionalContext), or None."""
    if os.environ.get(f"{ENV}_READ_GUARD_DISABLE", "").strip().lower() in ("1", "true", "yes", "on"):
        return None
    agent = short_agent(payload)
    if agent == READER:
        return None
    tool = str(payload.get("tool_name", ""))
    inp = payload.get("tool_input") if isinstance(payload.get("tool_input"), dict) else {}
    cwd = str(payload.get("cwd", "")) or os.getcwd()
    m = None

    if tool == "Read":
        if "offset" in inp or "limit" in inp or inp.get("pages"):
            return None
        path = str(inp.get("file_path", ""))
    elif tool in ("Bash", "PowerShell"):
        m = RE_SHELL_DUMP.match(str(inp.get("command", "")))
        if not m:
            return None
        path = m.group(2).strip()
        if not os.path.isabs(path):
            path = os.path.join(cwd, path)
    else:
        return None

    if (not path or exempt(path) or not is_source(path) or not in_scope(cwd)
            or not os.path.isfile(path) or not in_repo(path, cwd)):
        return None
    limit = threshold()
    lines, size = count_lines(path, limit)
    if lines <= limit:
        return None
    updated = dict(inp)
    if m is None:
        updated["offset"] = 1
        updated["limit"] = limit
        via, rule = "read", "whole-read"
    else:
        updated["command"] = shell_rewrite(tool, m.group(1), m.group(2).strip(), limit)
        via, rule = "shell", "shell-dump"
    metric(METRIC_EVENT, ["action=fixed", f"via={via}", f"agent={agent}", f"lines={lines}",
                          f"chars={size}", f"threshold={limit}"])
    hook_metric(rule, agent, len(json.dumps(inp)))
    return {"hookSpecificOutput": {"hookEventName": "PreToolUse",
                                   "updatedInput": updated,
                                   "additionalContext": context(path, lines, limit)}}


def main() -> int:
    try:
        payload = json.loads(sys.stdin.read() or "{}")
        res = decide(payload) if isinstance(payload, dict) else None
    except Exception:
        return 0
    if res:
        print(json.dumps(res))
    return 0


SAMPLE_NAME = "BigService.cs"
SAMPLE = """namespace App.Services;

public sealed class BigService : IBigService
{
    private readonly int _x;

    public BigService(int x)
    {
        _x = x;
    }

    public async Task<int> GetCountAsync(CancellationToken ct)
    {
        return await Task.FromResult(_x);
    }

    private static string Format(int value) => value.ToString();
}

public interface IBigService
{
}

public record OrderDto(int Id, string Name);
"""
SAMPLE_EXPECT = ["class BigService \u2192 3", "BigService() \u2192 7", "GetCountAsync() \u2192 12",
                 "Format() \u2192 17", "interface IBigService \u2192 20", "record OrderDto \u2192 24"]
TS_EXPECT = ["class BigService \u2192 3-18", "BigService() \u2192 7-10", "GetCountAsync() \u2192 12-15",
             "Format() \u2192 17;", "interface IBigService \u2192 20-22", "record OrderDto \u2192 24"]
NON_SOURCE = ("build.log", "appsettings.json", "pipeline.yml", "App.config.xml", "notes.txt")


def make_workspace(ws: str) -> None:
    os.makedirs(os.path.join(ws, ".claude", "rules"), exist_ok=True)
    with open(os.path.join(ws, MARKER), "w") as fh:
        fh.write("{}")


def self_test() -> int:
    global scratch_roots, TS_TIMEOUT
    real_roots = scratch_roots

    def test_roots() -> list[str]:
        return ["/scratchpad/"]

    os.environ[f"{ENV}_READ_GUARD_NO_METRICS"] = "1"
    scratch_roots = test_roots
    os.environ.pop(f"{ENV}_READ_GUARD_NODE", None)
    cache = tempfile.mkdtemp()
    os.environ[f"{ENV}_READ_GUARD_CACHE"] = cache
    ws = tempfile.mkdtemp()
    os.makedirs(os.path.join(ws, ".git"))
    scratch = os.path.join(ws, "scratchpad")
    os.makedirs(os.path.join(ws, "app", "src"))
    os.makedirs(scratch)
    make_workspace(ws)
    big = os.path.join(ws, "app", "src", SAMPLE_NAME)
    small = os.path.join(ws, "app", "src", "Small" + os.path.splitext(SAMPLE_NAME)[1])
    for name in NON_SOURCE:
        with open(os.path.join(ws, "app", name), "w") as fh:
            fh.write("line\n" * 2000 + "error CS0246: the build error at the end\n")
    sibling = os.path.join(ws, "lib", SAMPLE_NAME)
    os.makedirs(os.path.dirname(sibling))
    with open(sibling, "w") as fh:
        fh.write(SAMPLE + "x\n" * 1000)
    with open(big, "w") as fh:
        fh.write(SAMPLE + "x\n" * 1000)
    total = SAMPLE.count("\n") + 1000
    with open(small, "w") as fh:
        fh.write("x\n" * 10)
    with open(os.path.join(scratch, SAMPLE_NAME), "w") as fh:
        fh.write("x\n" * 1000)
    other = tempfile.mkdtemp()
    with open(os.path.join(other, SAMPLE_NAME), "w") as fh:
        fh.write("x\n" * 1000)
    rel = f"app/src/{SAMPLE_NAME}"

    def call(tool, inp, cwd=ws, **extra):
        return decide({"tool_name": tool, "tool_input": inp, "cwd": cwd, "session_id": "s1", **extra})

    def hso(res):
        return (res or {}).get("hookSpecificOutput", {})

    first = hso(call("Read", {"file_path": big}))
    again = hso(call("Read", {"file_path": big}, agent_type="x:some-agent"))
    ctx = first.get("additionalContext", "")
    cat = hso(call("Bash", {"command": f'cat "{big}"', "description": "dump"}))
    cat_rel = hso(call("Bash", {"command": f"cat {rel}"}))
    gc = hso(call("PowerShell", {"command": f"Get-Content -Raw '{big}'"}))
    have_node = node_binary() is not None
    os.environ[f"{ENV}_READ_GUARD_NODE"] = "none"
    fallback = context(big, total, 350)
    os.environ.pop(f"{ENV}_READ_GUARD_NODE")
    checks = [
        ("large whole read rewritten, not denied",
         "permissionDecision" not in first
         and first.get("updatedInput") == {"file_path": big, "offset": 1, "limit": 350}),
        ("context gives line count and range", f"has {total} lines; you got lines 1-350" in ctx),
        ("context names the reader", READER in ctx),
        ("tree-sitter outline: start-end lines" + ("" if have_node else " (SKIPPED: no node)"),
         not have_node or all(x in ctx for x in TS_EXPECT)),
        ("tree-sitter outline cached per (path, mtime, size)",
         not have_node or (len(os.listdir(cache)) == 1 and outline(big) == ts_outline(big))),
        ("no node (BLZ_READ_GUARD_NODE=none): regex outline",
         all(x in fallback for x in SAMPLE_EXPECT) and "3-18" not in fallback),
        ("no counter: a repeat gets the same rewrite", again == first),
        ("outline capped at 40 entries", len(outline(big)) <= OUTLINE_MAX),
        ("logs, json, yml, xml, txt never cut (Read)",
         all(call("Read", {"file_path": os.path.join(ws, "app", n)}) is None for n in NON_SOURCE)),
        ("cat build.log untouched: the errors at its end stay",
         call("Bash", {"command": "cat app/build.log"}) is None
         and call("PowerShell", {"command": "Get-Content app\\build.log"}) is None),
        ("file outside the repository untouched",
         call("Read", {"file_path": os.path.join(other, SAMPLE_NAME)}) is None),
        ("absolute Windows log outside the repo untouched",
         call("Read", {"file_path": "C:/Windows/Logs/CBS/CBS.log"}) is None),
        ("subfolder cwd: a file elsewhere in the same repo is rewritten",
         hso(call("Read", {"file_path": sibling}, cwd=os.path.join(ws, "app", "src")))
         .get("updatedInput", {}).get("limit") == 350),
        ("no outline when nothing matches",
         "Outline" not in context(os.path.join(other, SAMPLE_NAME), 1000, 350)),
        ("ranged read untouched (edit after a ranged read is fine)",
         call("Read", {"file_path": big, "offset": 10, "limit": 50}) is None),
        ("Edit is never touched", call("Edit", {"file_path": big, "old_string": "a", "new_string": "b"}) is None),
        ("small file untouched", call("Read", {"file_path": small}) is None),
        ("scratchpad skipped", call("Read", {"file_path": os.path.join(scratch, SAMPLE_NAME)}) is None),
        ("file-reader exempt", call("Read", {"file_path": big}, agent_type=f"plugin:{READER}") is None),
        ("workspace out of scope untouched",
         decide({"tool_name": "Read", "tool_input": {"file_path": os.path.join(other, SAMPLE_NAME)},
                 "cwd": other}) is None),
        ("shell cat rewritten to head",
         "permissionDecision" not in cat
         and cat.get("updatedInput") == {"command": f'head -n 350 "{big}"', "description": "dump"}),
        ("shell cat of a relative path keeps the path",
         cat_rel.get("updatedInput", {}).get("command") == f'head -n 350 "{rel}"'),
        ("shell context has the outline", SAMPLE_EXPECT[-1] in cat.get("additionalContext", "")),
        ("PowerShell Get-Content rewritten to -TotalCount",
         gc.get("updatedInput", {}).get("command") == f"Get-Content -TotalCount 350 '{big}'"),
        ("shell head untouched", call("Bash", {"command": f'head -50 "{big}"'}) is None),
        ("shell cat piped untouched", call("Bash", {"command": f'cat "{big}" | grep x'}) is None),
        ("agent short name", short_agent({"agent_type": "p:blazor-developer"}) == "blazor-developer"
         and short_agent({}) == "main"),
    ]
    sln = tempfile.mkdtemp()
    os.makedirs(os.path.join(sln, "Api"))
    with open(os.path.join(sln, "Api", "Api.csproj"), "w") as fh:
        fh.write("<Project />")
    page = os.path.join(sln, "Api", "Orders.razor")
    with open(page, "w") as fh:
        fh.write("@page \"/orders\"\n" + "<p>x</p>\n" * 400 + "@code {\n    private void Load()\n    {\n    }\n}\n")
    razor = hso(decide({"tool_name": "Read", "tool_input": {"file_path": page}, "cwd": sln}))
    checks += [
        ("a .NET workspace without the init marker is in scope (0-events fix)",
         razor.get("updatedInput", {}).get("limit") == 350),
        ("Razor outline: @page, @code, method",
         all(x in razor.get("additionalContext", "") for x in
             ('@page "/orders" \u2192 1', "@code \u2192 402", "Load() \u2192 403"))),
    ]
    shutil.rmtree(sln, ignore_errors=True)
    TS_TIMEOUT, real_timeout = 0.001, TS_TIMEOUT
    shutil.rmtree(cache, ignore_errors=True)
    timed_out = context(big, total, 350)
    TS_TIMEOUT = real_timeout
    checks.append(("node timeout: regex outline", all(x in timed_out for x in SAMPLE_EXPECT)))
    scratch_roots = real_roots
    checks.append(("Claude temp folder is scratch",
                   exempt("C:\\Users\\x\\AppData\\Local\\Temp\\claude\\abc\\scratchpad\\" + SAMPLE_NAME)))
    os.environ[f"{ENV}_READ_GUARD_DISABLE"] = "1"
    checks.append(("kill switch", call("Read", {"file_path": big}) is None))
    del os.environ[f"{ENV}_READ_GUARD_DISABLE"]
    ok = True
    for name, passed in checks:
        print(f"  {'PASS' if passed else 'FAIL'}  {name}")
        ok = ok and bool(passed)
    shutil.rmtree(ws, ignore_errors=True)
    shutil.rmtree(other, ignore_errors=True)
    shutil.rmtree(cache, ignore_errors=True)
    os.environ.pop(f"{ENV}_READ_GUARD_CACHE", None)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(self_test() if "--self-test" in sys.argv else main())
