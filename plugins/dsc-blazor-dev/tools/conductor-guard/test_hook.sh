#!/usr/bin/env bash
# Self-test for conductor-guard: plugin agents arrive prefixed (blazor-dev:blazor-conductor),
# and the guard must fire for the bare and the prefixed name alike.
set -u
H="$(cd "$(dirname "$0")" && pwd)/pretooluse_hook.sh"
FAIL=0
# case <ALLOW|DENY> <label> <agent_type> <tool> <path>
case_() {
  local want="$1" label="$2" agent="$3" tool="$4" path="$5" out got
  out="$(printf '{"session_id":"s","agent_type":"%s","agent_id":"x","tool_name":"%s","tool_input":{"file_path":"%s","content":"x"}}' \
    "$agent" "$tool" "$path" | bash "$H")"
  if [ -n "$out" ]; then got=DENY; else got=ALLOW; fi
  if [ "$got" = "$want" ]; then echo "ok   $label"; else echo "FAIL $label (want $want, got $got)"; FAIL=1; fi
}
case_ DENY  "bare blazor-conductor writes .cs"                    blazor-conductor            Write "C:/app/Svc.cs"
case_ DENY  "prefixed blazor-dev:blazor-conductor writes .razor"  blazor-dev:blazor-conductor Write "C:/app/Pages/A.razor"
case_ DENY  "prefixed blazor-conductor edits .cshtml"             blazor-dev:blazor-conductor Edit  "C:/app/Views/A.cshtml"
case_ ALLOW "prefixed blazor-conductor writes the plan .md"       blazor-dev:blazor-conductor Write "C:/app/plan.md"
case_ ALLOW "blazor-developer writes .cs"                         blazor-dev:blazor-developer Write "C:/app/Svc.cs"
exit "$FAIL"
