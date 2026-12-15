#!/usr/bin/env bash
#
# DSC wait guard -- PostToolUse on Bash|PowerShell (its own entry in hooks/hooks.json). When the
# harness moves a command to the background (the response carries backgroundTaskId and
# timedOutAfterMs), it arms the agent for 30 minutes and tells it to end its turn instead of
# polling. Every other call is ignored at once: this runs after every shell command, so the
# fast path is a text match, no python. The rules live in wait_guard.py; self-test:
# python tools/wait-guard/test_wait_guard.py
# Kill switch: DSC_WAIT_GUARD_DISABLE=1. No python on PATH -> silent. Silent when bc-dev is
# enabled too: bc-dev runs the same guard. The state folder is DSC_WAIT_GUARD_DIR, default
# ~/.claude/blz-cache/wait-guard (the same one the PreToolUse hook reads).
set -uo pipefail
[ "${DSC_WAIT_GUARD_DISABLE:-}" = "1" ] && exit 0
INPUT="$(cat 2>/dev/null || true)"
wg_re='"timedOutAfterMs"[[:space:]]*:[[:space:]]*[0-9]'
[[ $INPUT =~ $wg_re ]] || exit 0
wg_re='"backgroundTaskId"[[:space:]]*:'
[[ $INPUT =~ $wg_re ]] || exit 0
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$here/../hooks/lib.sh" 2>/dev/null || true
if command -v blz_bcdev_enabled >/dev/null 2>&1 && blz_bcdev_enabled; then exit 0; fi
dir="${DSC_WAIT_GUARD_DIR:-$HOME/.claude/blz-cache/wait-guard}"
for c in python3 python py; do
  command -v "$c" >/dev/null 2>&1 || continue
  "$c" -c '' >/dev/null 2>&1 || continue
  printf '%s' "$INPUT" | DSC_WAIT_GUARD_DIR="$dir" "$c" "$here/wait_guard.py" hook
  exit 0
done
exit 0
