#!/usr/bin/env bash
#
# DSC wait guard -- PreToolUse, routed by tools/hooks/pretooluse.sh for Bash|PowerShell|Monitor,
# and for any other tool only while this agent's wait is armed. It denies, for an agent whose command was
# moved to the background: a Monitor, a sleep or a poll that is not a real result, and any wait
# loop with no time limit. Without an armed wait it rewrites an unbounded Bash loop into
# timeout 540 bash -c '<loop>' (updatedInput, no permission decision) and denies an unbounded
# PowerShell loop (a deadline belongs in its condition). Only the command field is matched,
# never the description. The rules and their
# exceptions live in wait_guard.py; self-test: python tools/wait-guard/test_wait_guard.py
# Kill switch: DSC_WAIT_GUARD_DISABLE=1. No python on PATH -> silent. Silent when bc-dev is
# enabled too: bc-dev runs the same guard. The state folder is DSC_WAIT_GUARD_DIR, default
# ~/.claude/blz-cache/wait-guard; the PostToolUse hook (posttooluse_hook.sh) writes it.
set -uo pipefail
[ "${DSC_WAIT_GUARD_DISABLE:-}" = "1" ] && exit 0
INPUT="$(cat 2>/dev/null || true)"
dir="${DSC_WAIT_GUARD_DIR:-$HOME/.claude/blz-cache/wait-guard}"
wg_key=""
wg_re='"agent_id"[[:space:]]*:[[:space:]]*"([^"]+)"'
if [[ $INPUT =~ $wg_re ]]; then wg_key="${BASH_REMATCH[1]}"; else
  wg_re='"session_id"[[:space:]]*:[[:space:]]*"([^"]+)"'
  [[ $INPUT =~ $wg_re ]] && wg_key="${BASH_REMATCH[1]}"
fi
wg_key="${wg_key//[^A-Za-z0-9_-]/_}"
armed=0
[ -n "$wg_key" ] && [ -e "$dir/$wg_key.json" ] && armed=1
if [ "$armed" = "0" ]; then
  wg_cmd=""
  wg_re='"command"[[:space:]]*:[[:space:]]*"(([^"\\]|\\.)*)"'
  [[ $INPUT =~ $wg_re ]] && wg_cmd="${BASH_REMATCH[1]}"
  case "$wg_cmd" in
    *sleep*|*Sleep*|*until*|*while*|*tail*|*wait*) ;;
    *) exit 0 ;;
  esac
fi
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$here/../hooks/lib.sh" 2>/dev/null || true
if command -v blz_bcdev_enabled >/dev/null 2>&1 && blz_bcdev_enabled; then exit 0; fi
for c in python3 python py; do
  command -v "$c" >/dev/null 2>&1 || continue
  "$c" -c '' >/dev/null 2>&1 || continue
  printf '%s' "$INPUT" | DSC_WAIT_GUARD_DIR="$dir" "$c" "$here/wait_guard.py" hook
  exit 0
done
exit 0
