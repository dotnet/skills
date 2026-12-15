#!/usr/bin/env bash
# Self-test for prompt_hook.sh: one valid line in an initialized .NET workspace, silent in a
# .NET workspace that was not initialized, outside .NET and with the kill switch.
set -u
H="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/prompt_hook.sh"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
unset BLZ_ASSUME_DOTNET_WS BLZ_ASSUME_INITIALIZED BLZ_PROMPT_REMINDER_DISABLE
export BLZ_ASSUME_BCDEV=0
FAIL=0
ok() { echo "ok   $1"; }; bad() { echo "FAIL $1"; FAIL=1; }
mkdir -p "$T/init/.claude/rules" "$T/init/.git" "$T/plain/.git" "$T/other/.git"
: > "$T/init/.claude/rules/csharp-guidelines.md"; : > "$T/init/App.sln"; : > "$T/plain/App.sln"
P='{"session_id":"s","hook_event_name":"UserPromptSubmit","prompt":"add a filter"}'
out="$(cd "$T/init" && printf '%s' "$P" | bash "$H")"
printf '%s' "$out" | grep -q '"hookEventName":"UserPromptSubmit"' && printf '%s' "$out" | grep -q "blazor-developer via Task" \
  && [ "$(printf '%s\n' "$out" | wc -l)" -eq 1 ] && ok "initialized .NET workspace: one reminder line" || bad "initialized (got: $out)"
if command -v python >/dev/null 2>&1 && python -c '' >/dev/null 2>&1; then
  printf '%s' "$out" | python -c 'import json,sys; json.load(sys.stdin)' && ok "reminder is valid JSON" || bad "reminder is not JSON"
fi
out="$(cd "$T/plain" && printf '%s' "$P" | bash "$H")"
[ -z "$out" ] && ok "silent in a .NET workspace that was not initialized" || bad "not initialized (got: $out)"
out="$(cd "$T/other" && printf '%s' "$P" | bash "$H")"
[ -z "$out" ] && ok "silent outside .NET" || bad "outside .NET (got: $out)"
out="$(cd "$T/init" && printf '%s' "$P" | BLZ_PROMPT_REMINDER_DISABLE=1 bash "$H")"
[ -z "$out" ] && ok "kill switch" || bad "kill switch (got: $out)"
# bc-dev enabled: an AL workspace gets bc-dev's reminder only, never a second, contradictory one.
mkdir -p "$T/mixed/.claude/rules" "$T/mixed/.git" "$T/mixed/app"
: > "$T/mixed/.claude/rules/csharp-guidelines.md"; : > "$T/mixed/App.sln"; echo '{}' > "$T/mixed/app/app.json"
out="$(cd "$T/mixed" && printf '%s' "$P" | BLZ_ASSUME_BCDEV=1 bash "$H")"
[ -z "$out" ] && ok "bc-dev enabled + app.json: silent, bc-dev's reminder applies" || bad "bc-dev + AL workspace (got: $out)"
out="$(cd "$T/init" && printf '%s' "$P" | BLZ_ASSUME_BCDEV=1 bash "$H")"
printf '%s' "$out" | grep -q "blazor-developer via Task" && ok "bc-dev enabled, no app.json: the blazor reminder still speaks" \
  || bad "bc-dev enabled, .NET only (got: $out)"
out="$(cd "$T/mixed" && printf '%s' "$P" | BLZ_ASSUME_BCDEV=0 bash "$H")"
printf '%s' "$out" | grep -q "blazor-developer via Task" && ok "bc-dev not enabled: app.json alone does not silence it" \
  || bad "no bc-dev + app.json (got: $out)"
[ "$FAIL" -eq 0 ] && echo "ALL PASS" || echo "SOME FAILED"
exit "$FAIL"
