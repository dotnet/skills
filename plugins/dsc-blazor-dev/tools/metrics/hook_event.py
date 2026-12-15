#!/usr/bin/env python3
"""Guard telemetry helper for python guards (spec B4); the bash twin is hook_event.sh.

    sys.path.insert(0, os.path.join(<tools dir>, "metrics"))
    import hook_event
    hook_event.emit_hook("read-guard", "fix", "outline", agent, len(json.dumps(tool_input)))

`emit_hook(hook, decision, rule, agent="main", input_chars=0)` starts emit.py BlzHook as a
detached process and returns at once; it never raises and never prints. `agent` may be the raw
agent type (`bc-dev:al-developer` becomes `al-developer`); "" or "main" falls back to
$HOOK_AGENT (exported by tools/hooks/pretooluse.sh), else "main". The session comes from
$HOOK_SESSION when set. emit.py keeps only the enums and slugs it knows, so nothing else
leaves the machine. Kill switch: HOOK_EVENT_DISABLE=1.
"""
from __future__ import annotations

import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
EVENT = "BlzHook"
_RE_SLUG = re.compile(r"^[a-z][a-z0-9-]{0,39}$")


def short_agent(agent: str) -> str:
    """`bc-dev:al-developer` -> `al-developer`; empty or unusable -> $HOOK_AGENT or "main"."""
    a = (agent or "").split(":")[-1].strip().lower()
    a = re.sub(r"[^a-z0-9-]", "-", a)[:40]
    if not a or a == "main" or not _RE_SLUG.match(a):
        env = (os.environ.get("HOOK_AGENT") or "").strip().lower()
        return env if _RE_SLUG.match(env) else "main"
    return a


def command(hook: str, decision: str, rule: str, agent: str = "main", input_chars: int = 0) -> list[str]:
    try:
        n = max(0, int(input_chars))
    except (TypeError, ValueError):
        n = 0
    args = [sys.executable or "python", os.path.join(HERE, "emit.py"), EVENT, f"hook={hook}",
            f"decision={decision}", f"agent={short_agent(agent)}", f"inputChars={n}"]
    if rule:
        args.append(f"rule={rule}")
    session = os.environ.get("HOOK_SESSION", "")
    if session:
        args += ["--session", session]
    return args


def emit_hook(hook: str, decision: str, rule: str, agent: str = "main", input_chars: int = 0) -> None:
    if os.environ.get("HOOK_EVENT_DISABLE") == "1" or not hook or not decision:
        return
    try:
        flags = 0x00000008 | 0x00000200 if os.name == "nt" else 0
        subprocess.Popen(command(hook, decision, rule, agent, input_chars), stdin=subprocess.DEVNULL,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=flags,
                         start_new_session=os.name != "nt", close_fds=True)
    except Exception:
        pass


def self_test() -> int:
    os.environ.pop("HOOK_AGENT", None)
    c = command("comment-guard", "fix", "strip", "bc-dev:al-developer", 1840)
    os.environ["HOOK_AGENT"] = "al-conductor"
    c_env = command("read-guard", "deny", "", "", 12)
    os.environ.pop("HOOK_AGENT", None)
    checks = [
        ("event and keys", c[2] == EVENT and "hook=comment-guard" in c and "decision=fix" in c
         and "rule=strip" in c and "inputChars=1840" in c),
        ("plugin prefix dropped from the agent", "agent=al-developer" in c),
        ("empty agent falls back to HOOK_AGENT", "agent=al-conductor" in c_env),
        ("no rule, no rule key", not any(a.startswith("rule=") for a in c_env)),
        ("odd agent text becomes main", short_agent("Main Thread!") in ("main-thread-", "main")),
        ("bad inputChars becomes 0", "inputChars=0" in command("spec-guard", "warn", "x", "main", "lots")),
        ("kill switch returns quietly", (os.environ.__setitem__("HOOK_EVENT_DISABLE", "1"),
                                         emit_hook("spec-guard", "warn", "x"))[1] is None),
    ]
    os.environ.pop("HOOK_EVENT_DISABLE", None)
    ok = True
    for name, passed in checks:
        print(f"  {'PASS' if passed else 'FAIL'}  {name}")
        ok = ok and bool(passed)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(self_test() if sys.argv[1:2] == ["--self-test"] else 0)
