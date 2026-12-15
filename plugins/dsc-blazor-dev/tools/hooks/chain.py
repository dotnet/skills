#!/usr/bin/env python3
"""JSON half of the PreToolUse dispatcher's guard chaining (tools/hooks/pretooluse.sh).

The dispatcher stays pure bash on the common path. It starts this script only when a guard
rewrote the call (`updatedInput`) and more guards follow, or when two or more guards said
something on the same call. Records arrive on stdin separated by the ASCII record separator
(0x1E), so a Write's content never has to travel on a command line.

    python chain.py apply   < INPUT 0x1E GUARD_OUTPUT
        Prints INPUT with `tool_input` updated by the guard's `updatedInput`, for the next
        guard. Exit 1 (and nothing printed) when either record is not JSON.

    python chain.py merge   < ORIGINAL_INPUT 0x1E OUT_1 0x1E OUT_2 ...
        Prints ONE PreToolUse answer: `updatedInput` = the original `tool_input` updated by
        every guard's `updatedInput` in order (present only when some guard rewrote);
        `additionalContext` = every guard's context in order, joined by a blank line;
        `permissionDecision` = "ask" when any guard asked (the first asking guard's reason),
        else "allow" when any guard allowed, else absent so the normal permission flow runs.
        Deny never reaches this: the dispatcher stops at the first deny.

    python chain.py --self-test
"""
from __future__ import annotations

import json
import sys

RS = "\x1e"


def _load(text: str) -> dict | None:
    text = (text or "").strip()
    if not text:
        return None
    for cand in (text, text.splitlines()[-1]):
        try:
            d = json.loads(cand)
        except ValueError:
            continue
        if isinstance(d, dict):
            return d
    return None


def _hso(out: dict) -> dict:
    h = out.get("hookSpecificOutput")
    return h if isinstance(h, dict) else {}


def apply(records: list[str]) -> str | None:
    if len(records) < 2:
        return None
    inp, out = _load(records[0]), _load(records[1])
    if inp is None or out is None:
        return None
    upd = _hso(out).get("updatedInput")
    if not isinstance(upd, dict):
        return None
    ti = inp.get("tool_input") if isinstance(inp.get("tool_input"), dict) else {}
    inp["tool_input"] = {**ti, **upd}
    return json.dumps(inp, ensure_ascii=False)


def merge(records: list[str]) -> str | None:
    if not records:
        return None
    orig = _load(records[0]) or {}
    tool_input = dict(orig.get("tool_input") or {}) if isinstance(orig.get("tool_input"), dict) else {}
    rewritten = False
    contexts: list[str] = []
    ask = allow = None
    top: dict = {}
    for raw in records[1:]:
        out = _load(raw)
        if out is None:
            continue
        for k, v in out.items():
            if k != "hookSpecificOutput":
                top.setdefault(k, v)
        h = _hso(out)
        upd = h.get("updatedInput")
        if isinstance(upd, dict):
            tool_input.update(upd)
            rewritten = True
        ctx = h.get("additionalContext")
        if isinstance(ctx, str) and ctx.strip():
            contexts.append(ctx.strip())
        dec = h.get("permissionDecision")
        if dec == "ask" and ask is None:
            ask = h
        elif dec == "allow" and allow is None:
            allow = h
    hso: dict = {"hookEventName": "PreToolUse"}
    chosen = ask or allow
    if chosen is not None:
        hso["permissionDecision"] = chosen["permissionDecision"]
        if chosen.get("permissionDecisionReason"):
            hso["permissionDecisionReason"] = chosen["permissionDecisionReason"]
    if rewritten:
        hso["updatedInput"] = tool_input
    if contexts:
        hso["additionalContext"] = "\n\n".join(contexts)
    if len(hso) == 1 and not top:
        return None
    top["hookSpecificOutput"] = hso
    return json.dumps(top, ensure_ascii=False)


def self_test() -> int:
    inp = json.dumps({"tool_name": "Edit", "tool_input": {"file_path": "a.al", "old_string": "x", "new_string": "y // c"}})
    o1 = json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse",
                                            "updatedInput": {"file_path": "a.al", "old_string": "x", "new_string": "y"},
                                            "additionalContext": "one"}})
    o2 = json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "updatedInput": {"replace_all": True},
                                            "additionalContext": "two"}})
    o3 = json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "ask",
                                            "permissionDecisionReason": "why"}})
    nxt = json.loads(apply([inp, o1]) or "{}")
    m = json.loads(merge([inp, o1, "not json", o2, o3]) or "{}")["hookSpecificOutput"]
    checks = [
        ("apply feeds the rewrite to the next guard", nxt.get("tool_input", {}).get("new_string") == "y"),
        ("apply keeps the rest of the payload", nxt.get("tool_name") == "Edit"),
        ("apply without updatedInput is refused", apply([inp, o3]) is None),
        ("merge applies every rewrite in order",
         m.get("updatedInput") == {"file_path": "a.al", "old_string": "x", "new_string": "y", "replace_all": True}),
        ("merge joins contexts in order", m.get("additionalContext") == "one\n\ntwo"),
        ("merge keeps the ask and its reason", m.get("permissionDecision") == "ask" and m.get("permissionDecisionReason") == "why"),
        ("merge of nothing useful is silent", merge([inp, "", "garbage"]) is None),
        ("merge without a rewrite has no updatedInput",
         "updatedInput" not in json.loads(merge([inp, o3]) or "{}")["hookSpecificOutput"]),
    ]
    ok = True
    for name, passed in checks:
        print(f"  {'PASS' if passed else 'FAIL'}  {name}")
        ok = ok and bool(passed)
    return 0 if ok else 1


def main(argv: list[str]) -> int:
    if argv[:1] == ["--self-test"]:
        return self_test()
    try:
        data = sys.stdin.buffer.read().decode("utf-8", errors="replace")
        records = data.split(RS)
        res = apply(records) if argv[:1] == ["apply"] else merge(records) if argv[:1] == ["merge"] else None
    except Exception:
        return 1
    if res is None:
        return 1
    sys.stdout.buffer.write((res + "\n").encode("utf-8"))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
