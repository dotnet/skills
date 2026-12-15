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
#   3. routes by tool_name (with bc-dev enabled, comment-guard and the merge guard are skipped:
#      bc-dev runs its own on the same call) and feeds the same stdin to the guards:
#        Read                 -> tools/read-guard/pretooluse_hook.sh
#        Bash|PowerShell      -> tools/spec-guard/shell_check.sh (no shell write to the
#                                spec's answers.jsonl; skipped while the script is missing),
#                                then tools/git/merge_guard.sh (asks the user before a merge of a
#                                pull request someone else opened),
#                                then tools/read-guard/pretooluse_hook.sh,
#                                then tools/wait-guard/pretooluse_hook.sh (no sleep or poll
#                                while a moved command runs; no wait loop without a time limit)
#        Monitor              -> tools/wait-guard/pretooluse_hook.sh (denied while a wait is armed)
#        Write|Edit|MultiEdit -> tools/conductor-guard/pretooluse_hook.sh,
#                                then tools/comment-guard/pretooluse_hook.sh (no comments in
#                                code except documentation comments),
#                                then tools/spec-guard/write_check.sh (deferral wording in a
#                                spec, plan or architecture file: the write lands, the agent is told),
#                                then tools/main-thread-guard/pretooluse_hook.sh
#        Task|Agent           -> tools/spec-guard/launch_gate.sh (no conductor run while the
#                                spec has an unanswered open question or an unproven exclusion)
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
# Rewrites chain (spec B1): a guard that returns updatedInput (comment-guard strips a comment,
# read-guard narrows a Read, wait-guard wraps a loop) hands the REWRITTEN call to the guards
# after it, so a later guard judges what will really run and a second rewrite builds on the
# first. When two or more guards answer, tools/hooks/chain.py merges them into one answer: the
# accumulated updatedInput, every additionalContext in order, and an ask (or allow) if a guard
# made one. One answer passes through unchanged, and python starts only on these paths. No
# python (or chain.py fails): the first ask wins, printed as that guard wrote it, else the last
# rewrite.
#
# Exported for the guards: HOOK_AGENT (short agent type of the caller, after the last ':',
# lower case; "main" for the main thread), HOOK_SESSION (the session id) and PLUGIN_TOOLS
# (this tools/ folder), so a guard
# can `. "$PLUGIN_TOOLS/metrics/hook_event.sh"` and record its decision with
# `hook_event <hook> <decision> <rule> <inputChars>`.
#
# Each guard keeps its own kill switch (BLZ_READ_GUARD_DISABLE, BLZ_MAIN_THREAD_GUARD_DISABLE,
# BLZ_MERGE_GUARD_DISABLE, BLZ_METRICS_ALIVE_DISABLE, DSC_WAIT_GUARD_DISABLE, BLZ_SPEC_GUARD_DISABLE). A new guard goes
# into the case below, never as a new hooks.json entry. Self-test: tools/hooks/test_dispatchers.sh.
set -uo pipefail

INPUT="$(cat 2>/dev/null || true)"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." 2>/dev/null && pwd || echo .)"
export PLUGIN_TOOLS="$root"

ag_re='"agent_type"[[:space:]]*:[[:space:]]*"([^"]*)"'
HOOK_AGENT=main
if [[ $INPUT =~ $ag_re ]] && [ -n "${BASH_REMATCH[1]}" ]; then
  HOOK_AGENT="${BASH_REMATCH[1]##*:}"
  HOOK_AGENT="${HOOK_AGENT,,}"
  HOOK_AGENT="${HOOK_AGENT//[^a-z0-9-]/-}"
  HOOK_AGENT="${HOOK_AGENT:0:40}"
  [[ $HOOK_AGENT =~ ^[a-z] ]] || HOOK_AGENT=other
fi
export HOOK_AGENT
sid_re='"session_id"[[:space:]]*:[[:space:]]*"([A-Za-z0-9_-]+)"'
HOOK_SESSION=""
[[ $INPUT =~ $sid_re ]] && HOOK_SESSION="${BASH_REMATCH[1]}"
export HOOK_SESSION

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
  Bash|PowerShell)      guards=("spec-guard/shell_check.sh" "git/merge_guard.sh" "read-guard/pretooluse_hook.sh" "wait-guard/pretooluse_hook.sh") ;;
  Write|Edit|MultiEdit) guards=("conductor-guard/pretooluse_hook.sh" "comment-guard/pretooluse_hook.sh" "spec-guard/write_check.sh" "main-thread-guard/pretooluse_hook.sh") ;;
  Task|Agent)           guards=("spec-guard/launch_gate.sh") ;;
  *)                    [ "$armed" = "1" ] || exit 0; guards=() ;;
esac

if [ "$armed" = "1" ]; then
  case "$tool" in
    Bash|PowerShell|Monitor) ;;
    *) guards+=("wait-guard/pretooluse_hook.sh") ;;
  esac
fi

. "$root/hooks/lib.sh" 2>/dev/null || { blz_python() { :; }; blz_bcdev_enabled() { return 1; }; blz_bcdev_shared_guards() { return 1; }; }

# bc-dev 11.3.0 or later enabled too: Claude Code does not define how the updatedInput of two
# plugins' hooks on the same call combine, so two rewriters must never both act. From 11.3.0
# bc-dev runs the same comment-guard (Razor aware) and merge guard on every repo, so blazor-dev
# leaves them to it. An older or unknown bc-dev keeps blazor-dev's own: its comment-guard
# breaks .razor markup. (The wait-guard stands down by itself.) Read-guard, main-thread-guard,
# conductor-guard and spec-guard stay: they are this plugin's own.
if [ "${#guards[@]}" -gt 0 ] && case "$tool" in Bash|PowerShell|Write|Edit|MultiEdit) true ;; *) false ;; esac \
   && blz_bcdev_shared_guards; then
  kept=()
  for g in "${guards[@]}"; do
    case "$g" in comment-guard/*|git/merge_guard.sh) ;; *) kept+=("$g") ;; esac
  done
  guards=("${kept[@]}")
fi
RS=$'\x1e'
ORIG="$INPUT"
outputs=()
last_rewrite=""
n=${#guards[@]}
i=0
for g in "${guards[@]}"; do
  i=$((i + 1))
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
  outputs+=("$out")
  case "$out" in
    *'"updatedInput"'*)
      last_rewrite="$out"
      if [ "$i" -lt "$n" ]; then
        PY="$(blz_python)"
        if [ -n "$PY" ]; then
          next="$(printf '%s%s%s' "$INPUT" "$RS" "$out" | "$PY" "$root/hooks/chain.py" apply 2>/dev/null)" \
            && [ -n "$next" ] && INPUT="$next"
        fi
      fi ;;
  esac
done

[ "${#outputs[@]}" -eq 0 ] && exit 0
if [ "${#outputs[@]}" -eq 1 ]; then
  printf '%s\n' "${outputs[0]}"
  exit 0
fi
PY="$(blz_python)"
if [ -n "$PY" ]; then
  payload="$ORIG"
  for o in "${outputs[@]}"; do payload+="$RS$o"; done
  merged="$(printf '%s' "$payload" | "$PY" "$root/hooks/chain.py" merge 2>/dev/null)"
  [ -n "$merged" ] && { printf '%s\n' "$merged"; exit 0; }
fi
# No python, or chain.py failed: pick one answer without merging. A deny already returned above,
# so the first ask comes next, printed whole (its reason and its own updatedInput, if any).
# Another guard's rewrite cannot be attached to it safely without a JSON parser, so it is
# dropped: losing a rewrite only costs a correction, losing the ask runs a merge the user never
# approved (e.g. `gh pr merge 81 && while ...; sleep 5; done`: merge guard asks, wait-guard wraps).
# Only then the last rewrite, which carries the earlier ones applied through `chain.py apply`.
for o in "${outputs[@]}"; do
  if printf '%s' "$o" | grep -qE '"permissionDecision"[[:space:]]*:[[:space:]]*"ask"'; then
    printf '%s\n' "$o"
    exit 0
  fi
done
[ -n "$last_rewrite" ] && { printf '%s\n' "$last_rewrite"; exit 0; }
printf '%s\n' "${outputs[0]}"
exit 0
