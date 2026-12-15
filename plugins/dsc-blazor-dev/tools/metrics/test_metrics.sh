#!/usr/bin/env bash
# Runs every self-test in tools/metrics/: the marker parser, the Application Insights
# envelope builder (incl. connection-string resolution and the disable switch), and the
# heartbeat event shape. Exits non-zero if any assertion fails — including the privacy
# assertions (no customer path, no message body ever reaches an emitted record or envelope).
set -uo pipefail
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)/../hooks/lib.sh" 2>/dev/null || blz_python() { echo python3 python py; }
cd "$(dirname "${BASH_SOURCE[0]}")"
# Anything a self-test does send is marked as a test, so the estimation queries skip it.
export BLZ_METRICS_EXCLUDE=1

PY=""
for c in $(blz_python); do command -v "$c" >/dev/null 2>&1 && { PY="$c"; break; }; done
if [ -z "$PY" ]; then
  echo "no python interpreter on PATH" >&2
  exit 2
fi

status=0
for mod in usage ident parse_subagent emit session_end appinsights heartbeat hook_event; do
  echo "=== $mod ==="
  "$PY" "$mod.py" --self-test || status=1
  echo
done
echo "=== hook_event.sh ==="
HE="$(mktemp -d)"
J="$HE/metrics/blz-metrics.jsonl"
(
  export CLAUDE_PLUGIN_DATA="$HE" BLZ_METRICS_APPINSIGHTS_DISABLE=1 HOOK_AGENT="bc-dev:al-developer" HOOK_SESSION=""
  unset HOOK_EVENT_DISABLE
  . ./hook_event.sh
  hook_event comment-guard fix strip 1840
  hook_event "C:/secret/path.cs" deny "free text" 9
  HOOK_EVENT_DISABLE=1 hook_event spec-guard warn deferral 5
)
for _ in $(seq 1 100); do [ -s "$J" ] && break; sleep 0.1; done
sleep 1
if grep -q '"hook": "comment-guard"' "$J" 2>/dev/null && grep -q '"agent": "al-developer"' "$J" \
   && grep -q '"inputChars": 1840.0' "$J" && grep -q '"decision": "fix"' "$J"; then
  echo "  PASS  hook_event.sh records hook, decision, rule, short agent and inputChars in the background"
else
  echo "  FAIL  hook_event.sh record missing: $(cat "$J" 2>/dev/null | head -c 300)"; status=1
fi
if grep -qE 'secret|free text|spec-guard' "$J" 2>/dev/null; then
  echo "  FAIL  hook_event.sh: a path, free text or a disabled event reached the record"; status=1
else
  echo "  PASS  hook_event.sh: no path, no free text, kill switch honoured"
fi
rm -rf "$HE"
exit "$status"
