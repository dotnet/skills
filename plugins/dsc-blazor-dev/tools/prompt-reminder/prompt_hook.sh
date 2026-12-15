#!/usr/bin/env bash
#
# UserPromptSubmit hook (spec B5, the only UserPromptSubmit entry in hooks/hooks.json, one bash
# process, no python). In an initialized .NET workspace (a solution or project file here or one
# level down, and /blazor-dev:blazor-initialize ran: the same test main-thread-guard binds on) it
# adds one line of context to every user prompt: C#/Razor code goes to blazor-developer, and a
# main-thread Write/Edit of .cs/.razor is denied. A PreToolUse guard only runs after the model has
# written the whole file, so the reminder has to arrive before the model decides. Silent anywhere
# else.
#
# With bc-dev enabled it is also silent in an AL workspace (app.json at the session folder or one
# level down): that is exactly where bc-dev's own reminder speaks ("code goes to al-developer"),
# and the user must never get two contradictory reminders on one prompt.
#
# Kill switch: BLZ_PROMPT_REMINDER_DISABLE=1. Self-test: bash tools/prompt-reminder/test_prompt_hook.sh
set -uo pipefail
[ "${BLZ_PROMPT_REMINDER_DISABLE:-}" = "1" ] && exit 0
cat >/dev/null 2>&1 || true
. "$(cd "$(dirname "${BASH_SOURCE[0]}")/../hooks" 2>/dev/null && pwd)/lib.sh" 2>/dev/null || exit 0
blz_is_dotnet_ws || exit 0
blz_is_initialized || exit 0
if blz_bcdev_enabled; then
  for f in ./app.json ./*/app.json; do [ -f "$f" ] && exit 0; done
fi
printf '%s\n' '{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"Code edits in this repo go to blazor-developer via Task; describe the change, do not paste the code; a main-thread Write/Edit of .cs/.razor is denied."}}'
exit 0
