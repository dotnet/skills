#!/usr/bin/env bash
#
# Spec guard (gate mode) -- see the header of spec_guard.py for what it checks and why.
#   launch_gate.sh   PreToolUse Task|Agent, blazor-dev's own agents only (blazor-conductor, and
#                    blazor-developer when its prompt names a *.spec.md; bc-dev gates its own):
#                    denies the launch while a new-format spec has an unanswered Open Questions
#                    row, an Excluded row without a recorded "exclude" answer about that part, or
#                    an empty requirement-coverage cell. An old-template spec passes with a migrate
#                    note once per session. Several candidate specs and none named, a named spec
#                    that is missing, or an internal error -> ask, never a silent allow.
#   write_check.sh / shell_check.sh / answers_hook.sh: see their headers.
# Contract: decision JSON on stdout, exit 0; nothing to say -> silent. No working python -> silent.
# Kill switch: BLZ_SPEC_GUARD_DISABLE=1. Self-test: python tools/spec-guard/test_spec_guard.py
set -uo pipefail
[ "${BLZ_SPEC_GUARD_DISABLE:-}" = "1" ] && exit 0
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INPUT="$(cat 2>/dev/null || true)"
case "$INPUT" in *blazor-conductor*|*blazor-developer*) ;; *) exit 0 ;; esac
for c in python3 python py; do
  command -v "$c" >/dev/null 2>&1 || continue
  "$c" -c '' >/dev/null 2>&1 || continue
  out="$(printf '%s' "$INPUT" | "$c" "$here/spec_guard.py" gate --plugin blz 2>/dev/null)"; rc=$?
  if [ -z "$out" ] && [ "$rc" -ne 0 ]; then
    out='{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"Blazor spec gate: the spec check failed to run, so the spec was not checked. Decide whether the launch may go ahead."}}'
  fi
  [ -n "$out" ] && printf '%s\n' "$out"
  exit 0
done
exit 0
