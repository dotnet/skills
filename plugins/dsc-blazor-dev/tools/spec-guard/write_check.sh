#!/usr/bin/env bash
#
# Spec guard (write mode) -- see the header of spec_guard.py for what it checks and why.
#   write_check.sh   PreToolUse Write|Edit|MultiEdit. answers.jsonl under .dsc/.aldc/.blz ->
#                    deny here in bash (only the answers hook writes it). *.spec.md, *.plan.md,
#                    *.architecture.md -> spec_guard.py write: warns about added deferral wording
#                    and the rows a conductor launch would be denied for; never denies. Any other
#                    path exits before python starts.
#   shell_check.sh   PreToolUse Bash|PowerShell: denies a command that writes answers.jsonl.
#   answers_hook.sh  PostToolUse AskUserQuestion: records each answer as A-<n> in
#                    <git toplevel>/.dsc/answers.jsonl (shared by bc-dev and blazor-dev, git-ignored).
# Contract: decision JSON on stdout, exit 0; nothing to say -> silent. No working python -> the
# spec check is skipped (the answers.jsonl deny still works).
# Kill switch: BLZ_SPEC_GUARD_DISABLE=1. Self-test: python tools/spec-guard/test_spec_guard.py
set -uo pipefail
[ "${BLZ_SPEC_GUARD_DISABLE:-}" = "1" ] && exit 0
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INPUT="$(cat 2>/dev/null || true)"
fp="$(printf '%s' "$INPUT" | grep -oE '"file_path"[[:space:]]*:[[:space:]]*"([^"\\]|\\.)*"' | head -1 \
  | sed -E 's/^"file_path"[[:space:]]*:[[:space:]]*"//; s/"$//')"
fp="${fp//\\\\//}"
fp="${fp,,}"
case "/$fp" in
  */.dsc/answers.jsonl|*/.aldc/answers.jsonl|*/.blz/answers.jsonl)
    hook_event() { :; }
    . "$here/../metrics/hook_event.sh" >/dev/null 2>&1 || true
    hook_event spec-guard deny forged-answers "${#INPUT}" >/dev/null 2>&1 || true
    printf '%s\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Blazor spec guard: answers.jsonl is written only by the AskUserQuestion answers hook, so an answer ref A-<n> always stands for something the user chose. Ask the user with AskUserQuestion instead; reading the file is fine."}}'
    exit 0 ;;
  *.spec.md|*.plan.md|*.architecture.md) ;;
  *) exit 0 ;;
esac
for c in python3 python py; do
  command -v "$c" >/dev/null 2>&1 || continue
  "$c" -c '' >/dev/null 2>&1 || continue
  printf '%s' "$INPUT" | "$c" "$here/spec_guard.py" write --plugin blz
  exit 0
done
exit 0
