#!/usr/bin/env bash
# Self-test for the two hook dispatchers (issue #77):
#   pretooluse.sh   — a deny from each real guard still comes through, allows stay silent,
#                     the metrics heartbeat never prints, the first deny wins and exit 2 passes
#   sessionstart.sh — the merged additionalContext is ONE valid JSON payload, also when the
#                     scripts emit Windows paths, quotes, tabs and newlines; silent, garbage,
#                     crashing and timed-out scripts contribute nothing and do not block.
# Exits non-zero if any assertion fails. Needs python or node only to VALIDATE the JSON (the
# dispatchers themselves need neither); a missing read-guard python skips that one case.
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TOOLS="$(cd "$HERE/.." && pwd)"
PRE="$HERE/pretooluse.sh"
SS="$HERE/sessionstart.sh"

T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
export TMPDIR="$T"
# Nothing a test does may reach telemetry or the user's real state.
export BLZ_METRICS_EXCLUDE=1 BLZ_METRICS_APPINSIGHTS_DISABLE=1 BLZ_READ_GUARD_NO_METRICS=1
export CLAUDE_PLUGIN_DATA="$T/plugin-data" BLZ_LIVE_DIR="$T/live"
export BLZ_ASSUME_DOTNET_WS=1   # alive.sh only runs in a .NET workspace
unset BLZ_READ_GUARD_DISABLE BLZ_MAIN_THREAD_GUARD_DISABLE BLZ_FAST_PATH_DISABLE BLZ_SESSIONSTART_SCRIPTS
export DSC_WAIT_GUARD_DIR="$T/wait-guard"
unset DSC_WAIT_GUARD_DISABLE
# bc-dev off unless a case says otherwise: the user's real settings.json must not decide.
export BLZ_ASSUME_BCDEV=0

FAIL=0
ok()   { echo "ok   $1"; }
bad()  { echo "FAIL $1"; FAIL=1; }

PY=""
for c in python3 python py; do command -v "$c" >/dev/null 2>&1 && "$c" -c "" >/dev/null 2>&1 && { PY="$c"; break; }; done
NODE=""; command -v node >/dev/null 2>&1 && NODE=node

# winpath <posix path> -> a path python/node on this OS can open (C:/x/y on Git Bash).
winpath() { if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else printf '%s' "$1"; fi; }

# json_get <json> <dotted.path> -> prints the value, exit 1 if invalid JSON.
json_get() {
  if [ -n "$PY" ]; then
    printf '%s' "$1" | "$PY" -c 'import json,sys
d=json.load(sys.stdin)
for k in sys.argv[1].split("."): d=d[k]
sys.stdout.buffer.write((d if isinstance(d,str) else json.dumps(d)).encode("utf-8"))' "$2"
  elif [ -n "$NODE" ]; then
    printf '%s' "$1" | "$NODE" -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{let d=JSON.parse(s);for(const k of process.argv[1].split("."))d=d[k];process.stdout.write(typeof d==="string"?d:JSON.stringify(d))})' "$2"
  else
    return 2
  fi
}

# pre <label> <expect DENY|ASK|SILENT> <json>  [expected substring of the reason]
pre() {
  local label="$1" want="$2" json="$3" needle="${4:-}" out rc dec
  out="$(printf '%s' "$json" | bash "$PRE")"; rc=$?
  if [ "$rc" -ne 0 ]; then bad "$label (exit $rc)"; return; fi
  if [ "$want" = SILENT ]; then
    [ -z "$out" ] && ok "$label" || bad "$label (expected silence, got: ${out:0:120})"
    return
  fi
  local wantdec; wantdec="$(printf '%s' "$want" | tr '[:upper:]' '[:lower:]')"
  dec="$(json_get "$out" hookSpecificOutput.permissionDecision 2>/dev/null)"
  if [ "$dec" != "$wantdec" ]; then bad "$label (expected $wantdec, got: ${out:0:160})"; return; fi
  if [ -n "$needle" ] && ! printf '%s' "$out" | grep -qF "$needle"; then
    bad "$label (deny without '$needle')"; return
  fi
  [ "$(printf '%s\n' "$out" | wc -l)" -eq 1 ] && ok "$label" || bad "$label (more than one decision printed)"
}

# fix <label> <json> <dotted path in updatedInput> <expected value> [context needle]
# A guard that corrects the call: updatedInput set, no permission decision, one answer line.
fix() {
  local label="$1" json="$2" key="$3" want="$4" needle="${5:-}" out got
  out="$(printf '%s' "$json" | bash "$PRE")"
  got="$(json_get "$out" "hookSpecificOutput.updatedInput.$key" 2>/dev/null)"
  if [ "$got" != "$want" ]; then bad "$label (updatedInput.$key='$got', got: ${out:0:160})"; return; fi
  if printf '%s' "$out" | grep -q '"permissionDecision"'; then bad "$label (a fix must not decide: ${out:0:160})"; return; fi
  if [ -n "$needle" ] && ! json_get "$out" hookSpecificOutput.additionalContext 2>/dev/null | grep -qF "$needle"; then
    bad "$label (context without '$needle')"; return
  fi
  [ "$(printf '%s\n' "$out" | wc -l)" -eq 1 ] && ok "$label" || bad "$label (more than one answer printed)"
}

echo "=== pretooluse.sh: real guards ==="
# The guards bind only in a project that ran /blazor-dev:blazor-initialize.
WS="$T/ws"; mkdir -p "$WS/.claude/rules" "$WS/src/App.Server"
: > "$WS/.claude/rules/csharp-guidelines.md"; : > "$WS/App.sln"
for i in $(seq 1 400); do echo "    // line $i"; done > "$WS/src/App.Server/BigService.cs"
WSW="$(winpath "$WS")"
cd "$WS" || exit 1
pre "conductor-guard deny (blazor-conductor writes .cs)" DENY \
  '{"session_id":"s1","agent_type":"blazor-conductor","agent_id":"x","tool_name":"Write","tool_input":{"file_path":"C:\\app\\src\\A.cs","content":"x"}}' \
  "blazor-conductor is an orchestrator"
pre "main-thread-guard deny (main thread writes .razor)" DENY \
  '{"session_id":"s2","tool_name":"Write","tool_input":{"file_path":"C:\\app\\src\\Pages\\A.razor","content":"x"}}' \
  "the main thread does not write .cs/.razor/.cshtml files"
pre "main-thread-guard fast path stays silent" SILENT \
  '{"session_id":"s3","tool_name":"Edit","tool_input":{"file_path":"/a/b.cs","old_string":"/// tpyo","new_string":"/// typo"}}'
CG_JSON='{"session_id":"s9","agent_type":"blazor-dev:blazor-developer","agent_id":"z","tool_name":"Edit","tool_input":{"file_path":"/a/b.cs","old_string":"x = 1;","new_string":"// set x\nx = 2;"}}'
cg_out="$(printf '%s' "$CG_JSON" | bash "$PRE")"
if [ "$(json_get "$cg_out" hookSpecificOutput.updatedInput.new_string 2>/dev/null)" = "x = 2;" ] \
   && json_get "$cg_out" hookSpecificOutput.additionalContext 2>/dev/null | grep -q "REMOVED" \
   && ! printf '%s' "$cg_out" | grep -q '"permissionDecision"'; then
  ok "comment-guard strips the added comment, warns the agent, leaves the permission flow alone"
else
  bad "comment-guard rewrite (got: ${cg_out:0:200})"
fi
pre "comment-guard: an edit that only adds a comment is denied once, nothing to retry" DENY \
  '{"session_id":"s9","agent_type":"blazor-dev:blazor-developer","agent_id":"z","tool_name":"Edit","tool_input":{"file_path":"/a/b.cs","old_string":"x = 1;","new_string":"// set x\nx = 1;"}}' \
  "only added a forbidden comment"
pre "conductor-guard matches the plugin-prefixed agent type" DENY \
  '{"session_id":"s1b","agent_type":"blazor-dev:blazor-conductor","agent_id":"x","tool_name":"Write","tool_input":{"file_path":"C:\\app\\src\\A.cs","content":"x"}}' \
  "blazor-conductor is an orchestrator"
pre "subagent Edit of .cs is allowed" SILENT \
  '{"session_id":"s4","agent_type":"blazor-dev:blazor-developer","agent_id":"y","tool_name":"Edit","tool_input":{"file_path":"/a/b.cs","old_string":"a","new_string":"b"}}'
pre "main thread Write of .md is allowed" SILENT \
  '{"session_id":"s5","tool_name":"Write","tool_input":{"file_path":"/a/README.md","content":"x"}}'
pre "unguarded tool (Glob) is silent" SILENT \
  '{"session_id":"s6","tool_name":"Glob","tool_input":{"pattern":"**/*.cs"}}'
pre "ranged Read is silent" SILENT \
  '{"session_id":"s7","tool_name":"Read","tool_input":{"file_path":"/a/b.cs","offset":1,"limit":20}}'
pre "harmless shell command is silent" SILENT \
  '{"session_id":"s8","tool_name":"Bash","tool_input":{"command":"git status"}}'

# read-guard needs python and a large file in the initialized project.
if [ -n "$PY" ]; then
  fix "read-guard: a whole Read of a 400-line .cs becomes lines 1-350 plus an outline" \
    "{\"session_id\":\"s9\",\"cwd\":\"$WSW\",\"tool_name\":\"Read\",\"tool_input\":{\"file_path\":\"$WSW/src/App.Server/BigService.cs\"}}" limit 350 "read-guard:"
  fix "read-guard: the repeat gets the same fix (no deny counter, no escape)" \
    "{\"session_id\":\"s9\",\"cwd\":\"$WSW\",\"tool_name\":\"Read\",\"tool_input\":{\"file_path\":\"$WSW/src/App.Server/BigService.cs\"}}" limit 350
  pre "read-guard: a ranged Read is never touched" SILENT \
    "{\"session_id\":\"s9b\",\"cwd\":\"$WSW\",\"tool_name\":\"Read\",\"tool_input\":{\"file_path\":\"$WSW/src/App.Server/BigService.cs\",\"offset\":120,\"limit\":40}}"
  fix "read-guard: a shell cat of the file becomes head -n 350" \
    "{\"session_id\":\"s10\",\"cwd\":\"$WSW\",\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"cat src/App.Server/BigService.cs\"}}" \
    command "head -n 350 \"src/App.Server/BigService.cs\""
else
  echo "skip read-guard cases (no python: the read-guard fails open by design)"
fi

# The same calls in a project that never ran blazor-initialize: nothing is guarded.
PLAIN="$T/plain"; mkdir -p "$PLAIN/src"; : > "$PLAIN/Plain.sln"
cp "$WS/src/App.Server/BigService.cs" "$PLAIN/src/BigService.cs"
PLW="$(winpath "$PLAIN")"
cd "$PLAIN" || exit 1
pre "uninitialized project: main thread may write .cs" SILENT \
  '{"session_id":"p1","tool_name":"Write","tool_input":{"file_path":"C:\\x\\A.cs","content":"x"}}'
if [ -n "$PY" ]; then
  fix "uninitialized .NET workspace: the read-guard still narrows a whole Read" \
    "{\"session_id\":\"p2\",\"cwd\":\"$PLW\",\"tool_name\":\"Read\",\"tool_input\":{\"file_path\":\"$PLW/src/BigService.cs\"}}" limit 350
fi
NODOT="$T/nodotnet"; mkdir -p "$NODOT/src"; cp "$WS/src/App.Server/BigService.cs" "$NODOT/src/BigService.cs"
NDW="$(winpath "$NODOT")"
( cd "$NODOT" && BLZ_ASSUME_DOTNET_WS= pre "no .NET workspace: whole Read of a big .cs is allowed" SILENT \
  "{\"session_id\":\"p3\",\"cwd\":\"$NDW\",\"tool_name\":\"Read\",\"tool_input\":{\"file_path\":\"$NDW/src/BigService.cs\"}}" )
cd "$WS" || exit 1

# alive.sh runs in the background and writes its throttle stamp; it must never print.
rm -rf "$T/live"
out="$(printf '%s' '{"session_id":"alive-1","tool_name":"Glob","tool_input":{}}' | bash "$PRE")"
for _ in $(seq 1 50); do [ -f "$T/live/.alive-alive-1" ] && break; sleep 0.1; done
[ -z "$out" ] && [ -f "$T/live/.alive-alive-1" ] && ok "alive.sh ran in the background, printed nothing" \
  || bad "alive.sh (output='${out:0:80}', stamp present: $([ -f "$T/live/.alive-alive-1" ] && echo yes || echo no))"

echo
echo "=== pretooluse.sh: dispatch contract (fake guards) ==="
F="$T/fake/tools"; mkdir -p "$F/hooks" "$F/metrics" "$F/read-guard" "$F/conductor-guard" "$F/main-thread-guard"
cp "$PRE" "$F/hooks/pretooluse.sh"
printf '#!/usr/bin/env bash\ncat >/dev/null; exit 0\n' > "$F/metrics/alive.sh"
cat > "$F/conductor-guard/pretooluse_hook.sh" <<'EOF'
#!/usr/bin/env bash
cat >/dev/null
printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"first"}}\n'
EOF
cat > "$F/main-thread-guard/pretooluse_hook.sh" <<EOF
#!/usr/bin/env bash
cat >/dev/null
touch "$T/second-ran"
printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"second"}}\n'
EOF
cat > "$F/read-guard/pretooluse_hook.sh" <<'EOF'
#!/usr/bin/env bash
cat >/dev/null
echo "blocked by exit-2 guard" >&2
exit 2
EOF
out="$(printf '%s' '{"tool_name":"Write","tool_input":{}}' | bash "$F/hooks/pretooluse.sh")"
reason="$(json_get "$out" hookSpecificOutput.permissionDecisionReason 2>/dev/null)"
[ "$reason" = first ] && [ ! -f "$T/second-ran" ] && ok "first deny wins, later guard not run" \
  || bad "first deny wins (reason='$reason', second ran: $([ -f "$T/second-ran" ] && echo yes || echo no))"
err="$(printf '%s' '{"tool_name":"Read","tool_input":{}}' | bash "$F/hooks/pretooluse.sh" 2>&1 >/dev/null)"; rc=$?
[ "$rc" -eq 2 ] && [ "$err" = "blocked by exit-2 guard" ] && ok "exit 2 + stderr from a guard passes through" \
  || bad "exit 2 passthrough (rc=$rc, stderr='$err')"
cat > "$F/conductor-guard/pretooluse_hook.sh" <<'EOF'
#!/usr/bin/env bash
cat >/dev/null; exit 1
EOF
rm -f "$T/second-ran"
out="$(printf '%s' '{"tool_name":"Edit","tool_input":{}}' | bash "$F/hooks/pretooluse.sh")"; rc=$?
reason="$(json_get "$out" hookSpecificOutput.permissionDecisionReason 2>/dev/null)"
[ "$rc" -eq 0 ] && [ "$reason" = second ] && ok "a crashing guard does not hide the next guard's deny" \
  || bad "crashing guard (rc=$rc, reason='$reason')"

echo
echo "=== pretooluse.sh: rewrites chain (spec B1) ==="
cp "$TOOLS/hooks/chain.py" "$F/hooks/"
cp "$TOOLS/hooks/lib.sh" "$F/hooks/"
mkdir -p "$F/comment-guard" "$F/spec-guard"
if [ -n "$PY" ]; then
  "$PY" "$TOOLS/hooks/chain.py" --self-test >/dev/null && ok "chain.py self-test" || bad "chain.py self-test"
  mkrw() {
    cat > "$1" <<EOF
#!/usr/bin/env bash
"$PY" -c 'import json,sys
d=json.load(sys.stdin); ti=d.get("tool_input") or {}
print(json.dumps({"hookSpecificOutput":{"hookEventName":"PreToolUse","updatedInput":dict(ti,new_string=ti.get("new_string","")+"$2"),"additionalContext":"ctx-$2"}}))'
EOF
  }
  mkrw "$F/conductor-guard/pretooluse_hook.sh" A
  mkrw "$F/comment-guard/pretooluse_hook.sh" B
  printf '#!/usr/bin/env bash\ncat >/dev/null; printf "%%s|%%s|%%s" "$HOOK_AGENT" "$HOOK_SESSION" "$PLUGIN_TOOLS" > "%s/agent-seen"\n' "$T" > "$F/main-thread-guard/pretooluse_hook.sh"
  CH='{"session_id":"ch1","agent_type":"bc-dev:Al_Developer","tool_name":"Edit","tool_input":{"file_path":"/a/b.cs","old_string":"o","new_string":"x"}}'
  out="$(printf '%s' "$CH" | bash "$F/hooks/pretooluse.sh")"
  [ "$(json_get "$out" hookSpecificOutput.updatedInput.new_string 2>/dev/null)" = xAB ] \
    && [ "$(json_get "$out" hookSpecificOutput.updatedInput.file_path 2>/dev/null)" = /a/b.cs ] \
    && ok "two rewriters on one call: the second gets the first's rewrite, both applied" \
    || bad "two rewriters (got: ${out:0:220})"
  [ "$(json_get "$out" hookSpecificOutput.additionalContext 2>/dev/null)" = "ctx-A"$'\n\n'"ctx-B" ] \
    && ok "contexts concatenated in order" || bad "contexts (got: ${out:0:220})"
  printf '%s' "$out" | grep -q '"permissionDecision"' && bad "a pure rewrite must not set a permission decision" \
    || ok "a pure rewrite leaves the permission flow alone"
  [ "$(printf '%s\n' "$out" | wc -l)" -eq 1 ] && ok "one answer line" || bad "more than one answer line"
  IFS='|' read -r seen_agent seen_sid seen_tools < "$T/agent-seen"
  [ "$seen_agent" = al-developer ] && [ "$seen_sid" = ch1 ] && [ "$seen_tools" = "$F" ] \
    && ok "HOOK_AGENT (short, lower case), HOOK_SESSION and PLUGIN_TOOLS exported to the guards" \
    || bad "exports (agent='$seen_agent' session='$seen_sid' tools='$seen_tools')"
  printf '%s' '{"tool_name":"Edit","tool_input":{"new_string":"x"}}' | bash "$F/hooks/pretooluse.sh" >/dev/null
  IFS='|' read -r seen_agent _ _ < "$T/agent-seen"
  [ "$seen_agent" = main ] && ok "no agent_type: HOOK_AGENT=main" || bad "main thread HOOK_AGENT='$seen_agent'"
  printf '#!/usr/bin/env bash\ncat >/dev/null\nprintf %s\n' "'{\"hookSpecificOutput\":{\"hookEventName\":\"PreToolUse\",\"permissionDecision\":\"deny\",\"permissionDecisionReason\":\"denied-after-rewrite\"}}'" > "$F/main-thread-guard/pretooluse_hook.sh"
  out="$(printf '%s' "$CH" | bash "$F/hooks/pretooluse.sh")"
  [ "$(json_get "$out" hookSpecificOutput.permissionDecision 2>/dev/null)" = deny ] \
    && [ "$(json_get "$out" hookSpecificOutput.permissionDecisionReason 2>/dev/null)" = denied-after-rewrite ] \
    && ! printf '%s' "$out" | grep -q updatedInput \
    && ok "a deny after a rewrite wins" || bad "deny after rewrite (got: ${out:0:220})"
  printf '#!/usr/bin/env bash\ncat >/dev/null\nprintf %s\n' "'{\"hookSpecificOutput\":{\"hookEventName\":\"PreToolUse\",\"additionalContext\":\"spec-warn\"}}'" > "$F/spec-guard/write_check.sh"
  rm -f "$F/main-thread-guard/pretooluse_hook.sh"
  out="$(printf '%s' "$CH" | bash "$F/hooks/pretooluse.sh")"
  [ "$(json_get "$out" hookSpecificOutput.additionalContext 2>/dev/null)" = "ctx-A"$'\n\n'"ctx-B"$'\n\n'"spec-warn" ] \
    && ok "spec-guard/write_check.sh runs after comment-guard on Write/Edit/MultiEdit; a missing guard is skipped" \
    || bad "spec-guard routing (got: ${out:0:220})"
  out="$(printf '%s' '{"tool_name":"MultiEdit","tool_input":{"edits":[]}}' | bash "$F/hooks/pretooluse.sh")"
  printf '%s' "$out" | grep -q spec-warn && ok "MultiEdit is routed like Edit" || bad "MultiEdit routing (got: ${out:0:160})"
else
  echo "skip chaining cases (no python: the last rewrite wins by design)"
fi
printf '#!/usr/bin/env bash\ncat >/dev/null\nprintf %s\n' "'{\"hookSpecificOutput\":{\"hookEventName\":\"PreToolUse\",\"permissionDecision\":\"deny\",\"permissionDecisionReason\":\"gate\"}}'" > "$F/spec-guard/launch_gate.sh"
out="$(printf '%s' '{"tool_name":"Agent","tool_input":{"subagent_type":"blazor-dev:blazor-conductor","prompt":"run"}}' | bash "$F/hooks/pretooluse.sh")"
printf '%s' "$out" | grep -q '"gate"' && ok "Task/Agent routed to spec-guard/launch_gate.sh" || bad "launch gate routing (got: ${out:0:160})"
rm -f "$F/spec-guard/launch_gate.sh"
out="$(printf '%s' '{"tool_name":"Task","tool_input":{"prompt":"run"}}' | bash "$F/hooks/pretooluse.sh")"
[ -z "$out" ] && ok "missing launch gate: silent" || bad "missing launch gate (got: ${out:0:160})"

echo
echo "=== pretooluse.sh: shell routing, ask fallback, bc-dev coexistence (fake guards) ==="
mkdir -p "$F/git" "$F/wait-guard"
# answer <script> <json> [shell prefix]: a fake guard that prints <json> as its one answer line.
answer() { printf '#!/usr/bin/env bash\ncat >/dev/null\n%sprintf "%%s\\n" %s\n' "${3:-}" "'$2'" > "$1"; }
ASK='{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"merge-ask"}}'
RW='{"hookSpecificOutput":{"hookEventName":"PreToolUse","updatedInput":{"command":"timeout 540 bash"},"additionalContext":"wrapped"}}'
DENY_SC='{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"answers-jsonl"}}'
printf '#!/usr/bin/env bash\ncat >/dev/null; exit 0\n' > "$F/read-guard/pretooluse_hook.sh"
answer "$F/git/merge_guard.sh" "$ASK"
answer "$F/wait-guard/pretooluse_hook.sh" "$RW"
MERGE_CALL='{"session_id":"fb1","tool_name":"Bash","tool_input":{"command":"gh pr merge 81 && while true; do sleep 5; done"}}'
mv "$F/hooks/chain.py" "$F/hooks/chain.py.off"
out="$(printf '%s' "$MERGE_CALL" | bash "$F/hooks/pretooluse.sh")"
[ "$(json_get "$out" hookSpecificOutput.permissionDecision 2>/dev/null)" = ask ] \
  && [ "$(json_get "$out" hookSpecificOutput.permissionDecisionReason 2>/dev/null)" = merge-ask ] \
  && [ "$(printf '%s\n' "$out" | wc -l)" -eq 1 ] \
  && ok "chain.py unavailable: the merge guard's ask wins over the wait-guard's rewrite, reason kept" \
  || bad "ask fallback without chain.py (got: ${out:0:220})"
answer "$F/git/merge_guard.sh" "$RW"
answer "$F/wait-guard/pretooluse_hook.sh" "$ASK"
out="$(printf '%s' "$MERGE_CALL" | bash "$F/hooks/pretooluse.sh")"
[ "$(json_get "$out" hookSpecificOutput.permissionDecision 2>/dev/null)" = ask ] \
  && ok "chain.py unavailable: an ask after a rewrite still wins" || bad "ask after rewrite, no chain.py (got: ${out:0:220})"
answer "$F/wait-guard/pretooluse_hook.sh" "$RW"
out="$(printf '%s' "$MERGE_CALL" | bash "$F/hooks/pretooluse.sh")"
[ "$(json_get "$out" hookSpecificOutput.updatedInput.command 2>/dev/null)" = "timeout 540 bash" ] \
  && ok "chain.py unavailable, no ask: the last rewrite" || bad "rewrite fallback (got: ${out:0:220})"
mv "$F/hooks/chain.py.off" "$F/hooks/chain.py"
answer "$F/git/merge_guard.sh" "$ASK"
if [ -n "$PY" ]; then
  out="$(printf '%s' "$MERGE_CALL" | bash "$F/hooks/pretooluse.sh")"
  [ "$(json_get "$out" hookSpecificOutput.permissionDecision 2>/dev/null)" = ask ] \
    && [ "$(json_get "$out" hookSpecificOutput.updatedInput.command 2>/dev/null)" = "timeout 540 bash" ] \
    && ok "with chain.py: ask and rewrite merged into one answer" || bad "merged ask + rewrite (got: ${out:0:220})"
fi
answer "$F/spec-guard/shell_check.sh" "$DENY_SC"
for tl in Bash PowerShell; do
  out="$(printf '{"tool_name":"%s","tool_input":{"command":"echo x >> answers.jsonl"}}' "$tl" | bash "$F/hooks/pretooluse.sh")"
  [ "$(json_get "$out" hookSpecificOutput.permissionDecisionReason 2>/dev/null)" = answers-jsonl ] \
    && ok "$tl routed to spec-guard/shell_check.sh, its deny wins" || bad "$tl shell_check routing (got: ${out:0:160})"
done
rm -f "$F/spec-guard/shell_check.sh"
printf '#!/usr/bin/env bash\ncat >/dev/null; exit 0\n' > "$F/git/merge_guard.sh"
printf '#!/usr/bin/env bash\ncat >/dev/null; exit 0\n' > "$F/wait-guard/pretooluse_hook.sh"
out="$(printf '%s' '{"tool_name":"Bash","tool_input":{"command":"git status"}}' | bash "$F/hooks/pretooluse.sh")"
[ -z "$out" ] && ok "missing spec-guard/shell_check.sh: skipped silently" || bad "missing shell_check (got: ${out:0:160})"
# bc-dev >= 11.3.0 enabled: blazor-dev skips its comment-guard and merge guard (bc-dev runs the
# same on this call; two plugins' rewrites on one call have no defined merge). The rest still
# runs. An older or unknown bc-dev keeps blazor-dev's own (its comment-guard breaks Razor).
for g in comment-guard/pretooluse_hook.sh git/merge_guard.sh read-guard/pretooluse_hook.sh \
         conductor-guard/pretooluse_hook.sh main-thread-guard/pretooluse_hook.sh spec-guard/write_check.sh; do
  printf '#!/usr/bin/env bash\ncat >/dev/null; touch "%s/ran-%s"\n' "$T" "${g//\//_}" > "$F/$g"
done
answer "$F/spec-guard/shell_check.sh" '{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"sc"}}' "touch \"$T/ran-shell_check\"; "
ran() { [ -f "$T/ran-${1//\//_}" ]; }
rm -f "$T"/ran-*
printf '%s' '{"tool_name":"Edit","tool_input":{"file_path":"/a/b.cs","old_string":"a","new_string":"b"}}' | BLZ_ASSUME_BCDEV=1 BLZ_ASSUME_BCDEV_VERSION=11.3.0 bash "$F/hooks/pretooluse.sh" >/dev/null
printf '%s' '{"tool_name":"Bash","tool_input":{"command":"gh pr merge 81"}}' | BLZ_ASSUME_BCDEV=1 BLZ_ASSUME_BCDEV_VERSION=11.3.0 bash "$F/hooks/pretooluse.sh" >/dev/null
! ran comment-guard/pretooluse_hook.sh && ! ran git/merge_guard.sh \
  && ok "bc-dev 11.3.0 enabled: comment-guard and merge guard skipped" || bad "bc-dev enabled: comment/merge guard still ran"
ran read-guard/pretooluse_hook.sh && ran conductor-guard/pretooluse_hook.sh && ran main-thread-guard/pretooluse_hook.sh \
  && ran spec-guard/write_check.sh && [ -f "$T/ran-shell_check" ] \
  && ok "bc-dev enabled: read-guard, conductor-guard, main-thread-guard and spec-guard still run" \
  || bad "bc-dev enabled: a plugin-specific guard was skipped ($(ls "$T" | grep ran- | tr '\n' ' '))"
rm -f "$T"/ran-*
printf '%s' '{"tool_name":"Edit","tool_input":{"file_path":"/a/b.cs","old_string":"a","new_string":"b"}}' | BLZ_ASSUME_BCDEV=0 bash "$F/hooks/pretooluse.sh" >/dev/null
printf '%s' '{"tool_name":"Bash","tool_input":{"command":"gh pr merge 81"}}' | BLZ_ASSUME_BCDEV=0 bash "$F/hooks/pretooluse.sh" >/dev/null
ran comment-guard/pretooluse_hook.sh && ran git/merge_guard.sh \
  && ok "bc-dev not enabled: comment-guard and merge guard run" || bad "bc-dev off: comment/merge guard skipped"
for v in 11.2.0 ""; do
  rm -f "$T"/ran-*
  printf '%s' '{"tool_name":"Edit","tool_input":{"file_path":"/a/b.razor","old_string":"a","new_string":"b"}}' | BLZ_ASSUME_BCDEV=1 BLZ_ASSUME_BCDEV_VERSION="$v" bash "$F/hooks/pretooluse.sh" >/dev/null
  printf '%s' '{"tool_name":"Bash","tool_input":{"command":"gh pr merge 81"}}' | BLZ_ASSUME_BCDEV=1 BLZ_ASSUME_BCDEV_VERSION="$v" bash "$F/hooks/pretooluse.sh" >/dev/null
  ran comment-guard/pretooluse_hook.sh && ran git/merge_guard.sh \
    && ok "bc-dev enabled, version '${v:-unknown}': blazor-dev's comment-guard and merge guard still run" \
    || bad "bc-dev '${v:-unknown}': comment/merge guard skipped"
done
out="$(printf '%s' "$CG_JSON" | BLZ_ASSUME_BCDEV=1 BLZ_ASSUME_BCDEV_VERSION=11.3.0 bash "$PRE")"
[ -z "$out" ] && ok "real dispatcher, bc-dev enabled: the added comment is left to bc-dev's comment-guard" \
  || bad "real comment-guard ran next to bc-dev (got: ${out:0:160})"


echo
echo "=== lib.sh: bc-dev enabled (user + project settings) and its installed version ==="
LC="$T/libcfg"; LP="$T/libproj"; mkdir -p "$LC/plugins" "$LP/.claude"
libq() { ( unset BLZ_ASSUME_BCDEV BLZ_ASSUME_BCDEV_VERSION; export CLAUDE_CONFIG_DIR="$LC" CLAUDE_PROJECT_DIR="$LP" \
  BLZ_BCDEV_CACHE="$T/bcdev.cache" BLZ_PYTHON_CACHE="$T/python.cmd"; . "$HERE/lib.sh"; "$@" ); }
en() { libq blz_bcdev_enabled && echo on || echo off; }
[ "$(en)" = off ] && ok "no settings: bc-dev off" || bad "no settings"
printf '{"enabledPlugins":{"bc-dev@m": true}}' > "$LC/settings.json"
[ "$(en)" = on ] && ok "user settings enable bc-dev" || bad "user enable"
printf '{"enabledPlugins":{"bc-dev@m":false}}' > "$LP/.claude/settings.json"
[ "$(en)" = off ] && ok "project .claude/settings.json false wins over user true" || bad "project over user"
printf '{"enabledPlugins":{"bc-dev@m" : true}}' > "$LP/.claude/settings.local.json"
[ "$(en)" = on ] && ok "project settings.local.json wins over project settings.json" || bad "local over project"
rm -f "$LC/settings.json" "$LP/.claude/settings.local.json"
printf '{"enabledPlugins":{"bc-dev@m": true}}' > "$LP/.claude/settings.json"
[ "$(en)" = on ] && ok "project settings alone enable bc-dev" || bad "project-only enable"
sg() { libq blz_bcdev_shared_guards && echo shared || echo own; }
[ "$(sg)" = own ] && ok "no installed_plugins.json: version unknown, blazor-dev keeps its guards" || bad "unknown version"
if [ -n "$PY" ]; then
  ip() { printf '{"version":2,"plugins":{"bc-dev@m":[{"scope":"user","installPath":"x","version":"%s"}]}}' "$1" > "$LC/plugins/installed_plugins.json"; touch -d "@$2" "$LC/plugins/installed_plugins.json" 2>/dev/null || touch "$LC/plugins/installed_plugins.json"; }
  ip 11.2.0 1000000000
  [ "$(sg)" = own ] && [ "$(libq blz_bcdev_version)" = 11.2.0 ] && ok "bc-dev 11.2.0 installed: blazor-dev keeps its guards" || bad "11.2.0 (got $(libq blz_bcdev_version))"
  ip 11.3.0 1000000100
  [ "$(sg)" = shared ] && ok "bc-dev 11.3.0: guards left to bc-dev (new mtime refreshes the cache)" || bad "11.3.0 (got $(libq blz_bcdev_version))"
  ip 12.0 1000000200
  [ "$(sg)" = shared ] && ok "bc-dev 12.0: shared" || bad "12.0"
  grep -q '^1000000200|bc-dev@m|' "$T/bcdev.cache" && ok "lookup cached by mtime" || bad "cache ($(cat "$T/bcdev.cache" 2>/dev/null))"
  printf '1000000200|bc-dev@m|%s|9.9.9\n' "$LP" > "$T/bcdev.cache"
  [ "$(libq blz_bcdev_version)" = 9.9.9 ] && ok "same mtime: answer read from the cache, python not started" || bad "cache not used"
  printf '{"version":2,"plugins":{"bc-dev@m":[{"scope":"user","version":"11.3.0"},{"scope":"project","projectPath":"%s","version":"11.1.0"}]}}' "$(winpath "$LP")" > "$LC/plugins/installed_plugins.json"
  touch -d "@1000000300" "$LC/plugins/installed_plugins.json" 2>/dev/null
  [ "$(sg)" = own ] && ok "an older project-scope install for this project wins (lowest applies)" || bad "project scope (got $(libq blz_bcdev_version))"
  printf 'not json' > "$LC/plugins/installed_plugins.json"; touch -d "@1000000400" "$LC/plugins/installed_plugins.json" 2>/dev/null
  [ "$(sg)" = own ] && ok "unreadable installed_plugins.json: blazor-dev keeps its guards" || bad "unreadable"
else
  echo "skip installed-version cases (no python)"
fi
echo
echo "=== pretooluse.sh: wait guard (no sleep polls, no wait without a time limit) ==="
export BLZ_ASSUME_BCDEV=0
WGA="$T/wait-guard-armed"; mkdir -p "$WGA"
printf '{"armed_at": %s, "prompt_id": ""}' "$(date +%s)" > "$WGA/wg1.json"
UNTIL='until grep -q done log; do sleep 5; done'
shellcall() { printf '{"hook_event_name":"PreToolUse","session_id":"wg1","tool_name":"%s","tool_input":{"command":"%s"}}' "$1" "$2"; }
out="$(printf '%s' "$(shellcall Bash "$UNTIL")" | bash "$PRE")"
if printf '%s' "$out" | grep -q '"updatedInput"' && printf '%s' "$out" | grep -q 'timeout 540' \
   && ! printf '%s' "$out" | grep -q '"permissionDecision"'; then
  ok "wait guard wraps an unbounded until loop in timeout 540 (fix, no deny)"
else
  bad "wait guard unbounded loop (got: ${out:0:200})"
fi
pre "wait guard: a plain git status is silent" SILENT "$(shellcall Bash 'git status')"
export DSC_WAIT_GUARD_DIR="$WGA"
pre "wait guard denies a Monitor while a wait is armed" DENY \
  '{"hook_event_name":"PreToolUse","session_id":"wg1","tool_name":"Monitor","tool_input":{}}' "wasted turn"
WGO="$T/wait-guard-other"; mkdir -p "$WGO"
printf '{"armed_at": %s, "prompt_id": ""}' "$(date +%s)" > "$WGO/someone-else.json"
export DSC_WAIT_GUARD_DIR="$WGO"
pre "a wait armed by another agent does not deny this Monitor" SILENT \
  '{"hook_event_name":"PreToolUse","session_id":"wg1","tool_name":"Monitor","tool_input":{}}'
export DSC_WAIT_GUARD_DIR="$T/wait-guard"
out="$(printf '%s' "$(shellcall Bash "$UNTIL")" | DSC_WAIT_GUARD_DISABLE=1 bash "$PRE")"
[ -z "$out" ] && ok "wait guard kill switch (DSC_WAIT_GUARD_DISABLE=1) is silent" \
  || bad "wait guard kill switch (got: ${out:0:120})"
export BLZ_ASSUME_BCDEV=1
pre "blazor-dev leaves the unbounded loop to bc-dev when bc-dev is enabled" SILENT "$(shellcall Bash "$UNTIL")"
export BLZ_ASSUME_BCDEV=0

echo
echo "=== sessionstart.sh: merge ==="
S="$T/ss"; mkdir -p "$S"
# emit() as in tools/routing/precondition_hook.sh (backslash/quote literals built with octal escapes).
export EMIT_INC="$S/emit.inc"
cat > "$EMIT_INC" <<'EOF'
emit() {
  local esc bs dq
  bs=$(printf '\134'); dq=$(printf '\042'); esc="$1"
  esc="${esc//"$bs"/"$bs$bs"}"; esc="${esc//"$dq"/"$bs$dq"}"
  esc="${esc//$'\r'/}"; esc="${esc//$'\n'/${bs}n}"; esc="${esc//$'\t'/${bs}t}"
  printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"%s"}}\n' "$esc"
}
EOF
# printf format: Windows paths, a UNC path, double quotes, a newline and a tab.
export FMT='Analyzers in C:\\Users\\t.celano\\.alcops\\ and "quoted" \\\\server\\share.\nSecond line\tTabbed. arg=%s'
cat > "$S/paths.sh" <<'EOF'
#!/usr/bin/env bash
. "$EMIT_INC"; emit "$(printf "$FMT" "$1")"
EOF
cat > "$S/silent.sh"  <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
cat > "$S/garbage.sh" <<'EOF'
#!/usr/bin/env bash
echo "not json at all"; echo '{"hookSpecificOutput":{"hookEventName":"SessionStart"}}'
EOF
cat > "$S/crash.sh"   <<'EOF'
#!/usr/bin/env bash
echo '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"half'
exit 1
EOF
cat > "$S/slow.sh"    <<'EOF'
#!/usr/bin/env bash
sleep 8
. "$EMIT_INC"; emit "TOO LATE"
EOF
cat > "$S/plain.sh"   <<'EOF'
#!/usr/bin/env bash
. "$EMIT_INC"; emit "Routing nudge: it's fine -- 100% plain."
EOF
# shellcheck disable=SC2059 — FMT is the format on purpose
expected="$(printf "$FMT" SessionStart)"$'\n\n'"Routing nudge: it's fine -- 100% plain."

start=$(date +%s)
out="$(BLZ_SESSIONSTART_SCRIPTS="5 $S/paths.sh SessionStart
5 $S/silent.sh
5 $S/garbage.sh
5 $S/crash.sh
1 $S/slow.sh
5 $S/missing.sh
5 $S/plain.sh" bash "$SS" SessionStart </dev/null)"; rc=$?
elapsed=$(( $(date +%s) - start ))
[ "$rc" -eq 0 ] && ok "dispatcher exits 0" || bad "dispatcher exit $rc"
[ "$(printf '%s\n' "$out" | wc -l)" -eq 1 ] && ok "exactly one payload line" || bad "payload lines: $(printf '%s\n' "$out" | wc -l)"
ctx="$(json_get "$out" hookSpecificOutput.additionalContext)"; vrc=$?
if [ "$vrc" -eq 2 ]; then
  echo "skip JSON validation (neither python nor node on PATH)"
elif [ "$vrc" -ne 0 ]; then
  bad "merged payload is not valid JSON: ${out:0:300}"
else
  ok "merged payload is valid JSON"
  ev="$(json_get "$out" hookSpecificOutput.hookEventName)"
  [ "$ev" = SessionStart ] && ok "hookEventName is SessionStart" || bad "hookEventName='$ev'"
  [ "$ctx" = "$expected" ] && ok "backslashes, quotes, tabs, newlines round-trip; contexts joined by a blank line, in order" \
    || { bad "merged text differs"; printf -- '--- got\n%s\n--- want\n%s\n' "$ctx" "$expected"; }
fi
printf '%s' "$out" | grep -q "TOO LATE" && bad "timed-out script leaked into the payload" || ok "timed-out script contributes nothing"
[ "$elapsed" -le 5 ] && ok "per-script timeout honored (${elapsed}s total, slow script capped at 1s)" \
  || bad "took ${elapsed}s - the 1s timeout was not enforced"

# Same timeout without coreutils `timeout`: the sleep/kill watchdog fallback.
start=$(date +%s)
out="$(BLZ_SESSIONSTART_NO_TIMEOUT=1 BLZ_SESSIONSTART_SCRIPTS="1 $S/slow.sh
5 $S/plain.sh" bash "$SS" SessionStart </dev/null)"
elapsed=$(( $(date +%s) - start ))
ctx="$(json_get "$out" hookSpecificOutput.additionalContext 2>/dev/null)"
[ "$elapsed" -le 6 ] && [ "$ctx" = "Routing nudge: it's fine -- 100% plain." ] \
  && ok "watchdog fallback (no timeout binary) enforces the cap (${elapsed}s)" \
  || bad "watchdog fallback (${elapsed}s, ctx='$ctx')"

out="$(BLZ_SESSIONSTART_SCRIPTS="5 $S/silent.sh" bash "$SS" SessionStart </dev/null)"
[ -z "$out" ] && ok "no context at all -> prints nothing" || bad "expected silence, got: $out"

# The real, read-only SessionStart scripts (rules + routing) in a .NET workspace, through the
# real merge. The installers (.NET tools, Node, python) are not run: they install software.
out="$(cd "$WS" && BLZ_SESSIONSTART_SCRIPTS="15 rules/precondition_hook.sh SessionStart
15 routing/precondition_hook.sh SessionStart" bash "$SS" SessionStart </dev/null)"
ctx="$(json_get "$out" hookSpecificOutput.additionalContext)"; vrc=$?
if [ "$vrc" -eq 2 ]; then echo "skip real-scripts JSON validation (no python/node)"
elif [ "$vrc" -eq 0 ] && printf '%s' "$ctx" | grep -q "blazor-dev routing" && printf '%s' "$ctx" | grep -qi "rules"; then
  ok "real rules + routing hooks merge into valid JSON"
else
  bad "real rules + routing merge: ${out:0:300}"
fi

out="$(cd "$WS" && BLZ_ASSUME_BCDEV=0 BLZ_SESSIONSTART_SCRIPTS="5 wait-guard/rule_hook.sh SessionStart" bash "$SS" SessionStart </dev/null)"
printf '%s' "$out" | grep -q "DSC waiting rule" && ok "SessionStart merge contains the waiting rule" \
  || bad "SessionStart waiting rule: ${out:0:200}"

echo
[ "$FAIL" -eq 0 ] && echo "ALL PASS" || echo "SOME FAILED"
exit "$FAIL"
