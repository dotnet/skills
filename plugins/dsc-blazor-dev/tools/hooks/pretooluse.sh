#!/usr/bin/env bash
#
# blazor-dev PreToolUse dispatcher — the ONLY PreToolUse entry in hooks/hooks.json (no matcher, so
# it runs on every tool call).
#
# Why one process (bc-dev issue #77): on Windows every hook is a separate `cmd /c bash <script>`,
# and Claude Code starts the hooks of one event in parallel. Concurrent Git Bash (MSYS2)
# start-ups intermittently die before the script runs (`fatal error - add_item (...) failed,
# errno 1`), and the harness then silently skips that hook - guards included. Every tool call
# starts exactly one bash; the scripts below are children of a live MSYS process.
#
# What it does:
#   1. reads stdin once;
#   2. runs tools/metrics/alive.sh in the background (never blocks, never prints);
#   3. routes by tool_name and feeds the same stdin to the guards:
#        Read                 -> tools/read-guard/pretooluse_hook.sh
#        Bash|PowerShell      -> tools/git/merge_guard.sh (asks the user before a merge of a
#                                pull request someone else opened),
#                                then tools/read-guard/pretooluse_hook.sh,
#                                then tools/wait-guard/pretooluse_hook.sh (no sleep or poll
#                                while a moved command runs; no wait loop without a time limit)
#        Monitor              -> tools/wait-guard/pretooluse_hook.sh (denied while a wait is armed)
#        Write|Edit           -> tools/conductor-guard/pretooluse_hook.sh,
#                                then tools/comment-guard/pretooluse_hook.sh (no comments in
#                                code except documentation comments),
#                                then tools/main-thread-guard/pretooluse_hook.sh
#      any other tool         -> tools/wait-guard/pretooluse_hook.sh, but only while this agent's
#                                wait is armed (it disarms on real work); otherwise exit 0,
#                                silent. The same wait-guard runs after the routed guards of
#                                every other tool above while this agent's wait is armed.
#
# Contract kept from the guards themselves: a decision is JSON on stdout with exit 0
# (hookSpecificOutput.permissionDecision). The first guard that emits a deny wins and later
# guards are not run (main-thread-guard's fast-path counter must not tick for a call that is
# denied anyway). A guard that exits 2 is a blocking error in Claude Code's contract: its
# stderr already went to ours, and we exit 2 too. A guard that crashes with any other code
# is treated as "no decision". Guard stderr is passed through unchanged.
#
# Each guard keeps its own kill switch (BLZ_READ_GUARD_DISABLE, BLZ_MAIN_THREAD_GUARD_DISABLE,
# BLZ_MERGE_GUARD_DISABLE, BLZ_METRICS_ALIVE_DISABLE, DSC_WAIT_GUARD_DISABLE). A new guard goes
# into the case below, never as a new hooks.json entry. Self-test: tools/hooks/test_dispatchers.sh.
set -uo pipefail

INPUT="$(cat 2>/dev/null || true)"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." 2>/dev/null && pwd || echo .)"

waitdir="${DSC_WAIT_GUARD_DIR:-$HOME/.claude/blz-cache/wait-guard}"
wg_key=""
wg_re='"agent_id"[[:space:]]*:[[:space:]]*"([^"]+)"'
if [[ $INPUT =~ $wg_re ]]; then wg_key="${BASH_REMATCH[1]}"; else
  wg_re='"session_id"[[:space:]]*:[[:space:]]*"([^"]+)"'
  [[ $INPUT =~ $wg_re ]] && wg_key="${BASH_REMATCH[1]}"
fi
wg_key="${wg_key//[^A-Za-z0-9_-]/_}"
armed=0
[ -n "$wg_key" ] && [ -e "$waitdir/$wg_key.json" ] && armed=1
[ "${DSC_WAIT_GUARD_DISABLE:-}" = "1" ] && armed=0

# 1. Liveness heartbeat — fully detached, output discarded. `( cmd & )` reparents the child so
# the dispatcher does not wait for it.
if [ -f "$root/metrics/alive.sh" ]; then
  ( printf '%s' "$INPUT" | bash "$root/metrics/alive.sh" >/dev/null 2>&1 & ) >/dev/null 2>&1
fi

tool="$(printf '%s' "$INPUT" | grep -oE '"tool_name"[[:space:]]*:[[:space:]]*"[^"]*"' | head -1 \
  | sed -E 's/^"[^"]+"[[:space:]]*:[[:space:]]*"//; s/"$//' || true)"

case "$tool" in
  Read)                 guards=("read-guard/pretooluse_hook.sh") ;;
  Monitor)              guards=("wait-guard/pretooluse_hook.sh") ;;
  Bash|PowerShell)      guards=("git/merge_guard.sh" "read-guard/pretooluse_hook.sh" "wait-guard/pretooluse_hook.sh") ;;
  Write|Edit)           guards=("conductor-guard/pretooluse_hook.sh" "comment-guard/pretooluse_hook.sh" "main-thread-guard/pretooluse_hook.sh") ;;
  *)                    [ "$armed" = "1" ] || exit 0; guards=() ;;
esac

if [ "$armed" = "1" ]; then
  case "$tool" in
    Bash|PowerShell|Monitor) ;;
    *) guards+=("wait-guard/pretooluse_hook.sh") ;;
  esac
fi

first_output=""
rewrite_output=""
for g in "${guards[@]}"; do
  script="$root/$g"
  [ -f "$script" ] || continue
  out="$(printf '%s' "$INPUT" | bash "$script")"
  rc=$?
  if [ "$rc" -eq 2 ]; then
    # Blocking error: the guard's stderr is already on ours; anything it printed on stdout
    # is ignored by Claude Code for exit 2, same as before.
    exit 2
  fi
  [ "$rc" -eq 0 ] || continue
  [ -n "$out" ] || continue
  if printf '%s' "$out" | grep -qE '"permissionDecision"[[:space:]]*:[[:space:]]*"deny"'; then
    printf '%s\n' "$out"
    exit 0
  fi
  if printf '%s' "$out" | grep -q '"updatedInput"'; then
    rewrite_output="$out"
    continue
  fi
  [ -z "$first_output" ] && first_output="$out"
done

# A guard that rewrote the input (comment-guard strips forbidden comments) wins over other
# non-deny outputs: dropping it would run the unrewritten call.
[ -n "$rewrite_output" ] && { printf '%s\n' "$rewrite_output"; exit 0; }

# No deny: pass on the first non-deny decision a guard made (freshdesk-guard's "ask" on
# createTicketNote; an "allow" would pass the same way). Otherwise silent.
[ -n "$first_output" ] && printf '%s\n' "$first_output"
exit 0
