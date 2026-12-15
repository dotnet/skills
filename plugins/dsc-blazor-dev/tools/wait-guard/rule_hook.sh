#!/usr/bin/env bash
#
# DSC waiting rule -- SessionStart (run by tools/hooks/sessionstart.sh). Always on unless the
# kill switch DSC_WAIT_GUARD_DISABLE=1 is set. The rule reaches every session; the wait guard
# (pretooluse_hook.sh and posttooluse_hook.sh) enforces it on every shell call and Monitor.
# Silent when bc-dev is enabled: bc-dev injects the same rule.
set -uo pipefail
[ "${DSC_WAIT_GUARD_DISABLE:-}" = "1" ] && exit 0
. "$(cd "$(dirname "${BASH_SOURCE[0]}")/../hooks" 2>/dev/null && pwd)/lib.sh" 2>/dev/null || true
if command -v blz_bcdev_enabled >/dev/null 2>&1 && blz_bcdev_enabled; then exit 0; fi
EVENT="${1:-SessionStart}"
msg="DSC waiting rule -- wait for a long command in silence. Run it in the foreground with a timeout that fits it. If the harness moves it to the background and says you will be notified when it completes, end your turn with no tool call: no Monitor, no sleep, no re-reading its output file; you are resumed with the result. Use run_in_background only when you have other work to do meanwhile. A wait loop always carries a time limit (Bash: timeout 540 bash -c '<loop>' with tool timeout 600000; PowerShell: a deadline in the loop condition, set with (Get-Date).AddMinutes(9)), so a wait that never ends shows up as a timeout. A guard denies a monitor, a sleep or a poll while a moved command is running, and a PowerShell wait loop without a deadline. A Bash wait loop without a time limit is wrapped for you in timeout 540 bash -c '<loop>', and only the loop: exit 124 means it timed out, and cd/export inside the loop no longer carry over to later commands. A command started with run_in_background is never wrapped."
printf '{"hookSpecificOutput":{"hookEventName":"%s","additionalContext":"%s"}}\n' "$EVENT" "$msg"
