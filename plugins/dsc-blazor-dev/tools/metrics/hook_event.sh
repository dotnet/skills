#!/usr/bin/env bash
#
# Guard telemetry helper (spec B4). Sourced, never run; prints nothing, never fails the caller.
#
#   . "$PLUGIN_TOOLS/metrics/hook_event.sh"
#   hook_event <hook> <decision> <rule> <inputChars>
#
# Sends one BlzHook event through tools/metrics/emit.py, in the background (nohup, detached):
# the guard's answer is never delayed by it and a missing python or a failed send is silent.
#   hook        read-guard | wait-guard | comment-guard | conductor-guard | main-thread-guard |
#               al-go-guard | merge-guard | bc-guard | freshdesk-guard | issue-run-guard |
#               spec-guard | startup-hint
#   decision    deny | ask | fix | warn | allow
#   rule        a short slug naming what fired (^[a-z][a-z0-9-]{0,39}$), "" for none
#   inputChars  length of the tool input the guard judged, a whole number (0 when unknown)
# The agent comes from $HOOK_AGENT (exported by tools/hooks/pretooluse.sh: the short agent type,
# "main" for the main thread), else "main"; the session from $HOOK_SESSION when set. emit.py
# drops any value outside those sets, so a path or free text never leaves the machine.
#
# Locating this file: tools/hooks/pretooluse.sh exports PLUGIN_TOOLS (the plugin's tools/
# folder) to every guard it runs. A guard started some other way (its own self-test) computes
# it from its own place, one level below tools/:
#   PLUGIN_TOOLS="${PLUGIN_TOOLS:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
# This file finds emit.py and python from its own location (BASH_SOURCE), not the caller's.
#
# Kill switch: HOOK_EVENT_DISABLE=1 (also for self-tests that must not record anything).

_HOOK_EVENT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)"
. "$_HOOK_EVENT_DIR/../hooks/lib.sh" 2>/dev/null || blz_python() { :; }

hook_event() {
  [ "${HOOK_EVENT_DISABLE:-}" = "1" ] && return 0
  local hook="${1:-}" decision="${2:-}" rule="${3:-}" chars="${4:-0}" agent="${HOOK_AGENT:-main}" py
  [ -n "$hook" ] && [ -n "$decision" ] || return 0
  [[ $chars =~ ^[0-9]+$ ]] || chars=0
  agent="${agent##*:}"
  agent="${agent,,}"
  agent="${agent//[^a-z0-9-]/-}"
  agent="${agent:0:40}"
  [[ $agent =~ ^[a-z] ]] || agent=main
  py="$(blz_python 2>/dev/null)"
  [ -n "$py" ] && [ -f "$_HOOK_EVENT_DIR/emit.py" ] || return 0
  (
    nohup "$py" "$_HOOK_EVENT_DIR/emit.py" BlzHook "hook=$hook" "decision=$decision" \
      ${rule:+"rule=$rule"} "agent=$agent" "inputChars=$chars" \
      ${HOOK_SESSION:+--session "$HOOK_SESSION"} </dev/null >/dev/null 2>&1 &
  ) >/dev/null 2>&1
  return 0
}
