#!/usr/bin/env bash
#
# Spec guard (shell mode) -- see the header of spec_guard.py.
#   shell_check.sh   PreToolUse Bash|PowerShell: denies a command that writes an answers.jsonl
#                    under .dsc/.aldc/.blz (redirection, tee, sed -i, Out-File/Set-Content/
#                    Add-Content, cp/mv/Copy-Item onto it, a python/node script writing it).
#                    Reading it is fine. Only the AskUserQuestion answers hook writes answers, so
#                    an A-<n> ref always stands for something the user chose.
# A command that does not name answers.jsonl exits here, before python starts (python decides
# the rest: a cd into .dsc, a variable holding the path, a bare answers.jsonl in such a repo).
# No working python
# -> a coarse bash check (the file named plus a write operator) decides.
# Contract: decision JSON on stdout, exit 0; allowed -> silent.
# Kill switch: BLZ_SPEC_GUARD_DISABLE=1. Self-test: python tools/spec-guard/test_spec_guard.py
set -uo pipefail
[ "${BLZ_SPEC_GUARD_DISABLE:-}" = "1" ] && exit 0
INPUT="$(cat 2>/dev/null || true)"
case "$INPUT" in *answers.jsonl*|*ANSWERS.JSONL*) ;; *) exit 0 ;; esac
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
for c in python3 python py; do
  command -v "$c" >/dev/null 2>&1 || continue
  "$c" -c '' >/dev/null 2>&1 || continue
  printf '%s' "$INPUT" | "$c" "$here/spec_guard.py" shell --plugin blz
  exit 0
done
if printf '%s' "$INPUT" | grep -qiE '>|\btee\b|\bsed\b.*-i|Out-File|Set-Content|Add-Content|\bcp\b|\bmv\b|Copy-Item|Move-Item'; then
  printf '%s\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Blazor spec guard: answers.jsonl is written only by the AskUserQuestion answers hook. Ask the user with AskUserQuestion instead; reading the file is fine."}}'
fi
exit 0
