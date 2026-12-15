"""Self-test for wait_guard.py: python test_wait_guard.py"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import wait_guard as wg

os.environ["DSC_WAIT_GUARD_NO_TELEMETRY"] = "1"
NOW = time.time()
UNTIL_LOOP = "until grep -q done log; do sleep 5; done"
TIMED_LOOP = "timeout 900 bash -c 'until grep -q done log; do sleep 5; done'"
PS_LOOP = "while ($true) { if (Test-Path x) { break }; Start-Sleep 5 }"
PS_DEADLINE = ("$end=(Get-Date).AddMinutes(5); while (-not (Test-Path x) -and (Get-Date) -lt $end)"
               " { Start-Sleep 5 }")
AUTO_MOVED = {"stdout": "", "stderr": "", "interrupted": False, "backgroundTaskId": "bg1",
              "timedOutAfterMs": 180000, "subagentCapApplied": True}


def shell(command, tool="Bash", agent="a1", prompt_id="", event="PreToolUse"):
    payload = {"hook_event_name": event, "tool_name": tool, "agent_id": agent,
               "tool_input": {"command": command}}
    if prompt_id:
        payload["prompt_id"] = prompt_id
    return payload


def other(tool, agent="a1", prompt_id=""):
    payload = {"hook_event_name": "PreToolUse", "tool_name": tool, "agent_id": agent,
               "tool_input": {}}
    if prompt_id:
        payload["prompt_id"] = prompt_id
    return payload


def reason_of(result):
    return result["hookSpecificOutput"]["permissionDecisionReason"]


NOT_WAITS = [
    'git commit -m "retry until ok, then sleep"',
    'gh pr create --title t --body "poll while it runs, then sleep 5; until done"',
    "gh pr create --body \"$(cat <<'EOF'\nwhile true; do sleep 5; done\nEOF\n)\"",
    'grep -n "while" x.al',
    "dotnet test --filter Sleep",
    "cat src/Sleep/x.cs",
    'python -c "import time; time.sleep(1)"',
    "echo 'tail -f log'",
]
STILL_WAITS = [
    "while true; do sleep 5; done",
    "until curl -s x; do sleep 2; done",
    "tail -f log",
]


class MovedToBackground(unittest.TestCase):
    def test_auto_moved_dict_and_json_string(self):
        self.assertTrue(wg.moved_to_background(AUTO_MOVED))
        self.assertTrue(wg.moved_to_background(json.dumps(AUTO_MOVED)))

    def test_not_moved(self):
        self.assertFalse(wg.moved_to_background({"stdout": "", "backgroundTaskId": "b2"}))
        self.assertFalse(wg.moved_to_background({"stdout": "exit=0", "stderr": ""}))
        self.assertFalse(wg.moved_to_background(dict(AUTO_MOVED, backgroundedByUser=True)))
        self.assertFalse(wg.moved_to_background(dict(AUTO_MOVED, timedOutAfterMs=True)))
        self.assertFalse(wg.moved_to_background({"stdout": "Command was moved to the background"}))
        self.assertFalse(wg.moved_to_background("Command was moved to the background"))
        self.assertFalse(wg.moved_to_background(None))


class Unbounded(unittest.TestCase):
    def test_bash_loops_and_follow(self):
        self.assertTrue(wg.is_unbounded("Bash", UNTIL_LOOP))
        self.assertFalse(wg.is_unbounded("Bash", TIMED_LOOP))
        self.assertTrue(wg.is_unbounded("Bash", "tail -f log"))
        self.assertFalse(wg.is_unbounded("Bash", "timeout 60 tail -f log"))
        self.assertFalse(wg.is_unbounded("Bash", "sleep 30; tail log"))
        script = "cat > run.sh <<'EOF'\nwhile true; do sleep 1; done\nEOF\n"
        self.assertFalse(wg.is_unbounded("Bash", script))

    def test_powershell_loops(self):
        self.assertTrue(wg.is_unbounded("PowerShell", PS_LOOP))
        self.assertFalse(wg.is_unbounded("PowerShell", PS_DEADLINE))
        self.assertFalse(wg.is_unbounded("PowerShell", "foreach ($i in 1..30) { Start-Sleep 5 }"))
        self.assertFalse(wg.is_unbounded("PowerShell", 'Write-Host "do it now"; Start-Sleep 5'))
        self.assertTrue(wg.is_unbounded("PowerShell", "do { Start-Sleep 5 } until (Test-Path x)"))

    def test_command_words_only(self):
        for command in NOT_WAITS:
            self.assertFalse(wg.maybe_wait(command), command)
            self.assertFalse(wg.is_unbounded("Bash", command), command)
        for command in STILL_WAITS:
            self.assertTrue(wg.is_unbounded("Bash", command), command)
        self.assertFalse(wg.is_unbounded("Bash", "cd /tmp/while && ls"))
        self.assertTrue(wg.is_unbounded("Bash", "/usr/bin/tail -f /var/log/x.log"))
        self.assertTrue(wg.is_unbounded("Bash", "bash -c 'while true; do sleep 1; done'"))
        self.assertFalse(wg.is_unbounded(
            "PowerShell", 'Write-Host "while ($true) { Start-Sleep 5 }"'))
        self.assertTrue(wg.is_unbounded(
            "PowerShell", "pwsh -Command \"while ($true) { Start-Sleep 5 }\""))

    def test_other_tools_never_unbounded(self):
        self.assertFalse(wg.is_unbounded("Read", UNTIL_LOOP))


class BoundedWait(unittest.TestCase):
    def test_bash(self):
        self.assertTrue(wg.is_bounded_wait("Bash", TIMED_LOOP))
        self.assertFalse(wg.is_bounded_wait("Bash", UNTIL_LOOP))
        self.assertTrue(wg.is_bounded_wait("Bash", "for i in $(seq 1 30); do sleep 10; done"))
        self.assertFalse(wg.is_bounded_wait("Bash", "sleep 30; tail log"))

    def test_powershell(self):
        self.assertTrue(wg.is_bounded_wait("PowerShell", PS_DEADLINE))
        self.assertFalse(wg.is_bounded_wait("PowerShell", "Start-Sleep 30; Get-Content log"))


class Programs(unittest.TestCase):
    def test_peek_and_unknown(self):
        self.assertTrue(wg.is_peek(wg.programs("tail -n 5 log | grep ok")))
        self.assertFalse(wg.is_peek(wg.programs("git status")))
        self.assertEqual(wg.programs("cat $(ls)"), [])
        self.assertFalse(wg.is_peek(wg.programs("cat $(ls)")))

    def test_path_var_and_exe(self):
        self.assertEqual(wg.programs("FOO=1 /usr/bin/Tail.exe x && (ls -l)"), ["tail", "ls"])

    def test_redirections_are_not_programs(self):
        self.assertEqual(wg.programs("tail -n 5 log 2>&1"), ["tail"])
        self.assertTrue(wg.is_peek(wg.programs("tail -n 5 log 2>&1")))
        self.assertEqual(wg.programs("cat log 2>/dev/null | grep ok"), ["cat", "grep"])
        self.assertEqual(wg.programs("git status > out.txt 2>&1"), ["git"])
        self.assertFalse(wg.is_peek(wg.programs("git status > out.txt 2>&1")))


class Handle(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.state = self.folder.name

    def tearDown(self):
        self.folder.cleanup()

    def armed_agent(self, prompt_id=""):
        wg.arm(self.state, "a1", NOW, prompt_id)
        self.assertTrue(os.path.exists(os.path.join(self.state, "a1.json")))

    def test_post_tool_use_arms_and_returns_quiet_context(self):
        payload = {"hook_event_name": "PostToolUse", "tool_name": "Bash", "agent_id": "a1",
                   "tool_input": {"command": "make"}, "tool_response": AUTO_MOVED}
        result = wg.handle(payload, self.state, NOW)
        self.assertEqual(result["hookSpecificOutput"]["additionalContext"], wg.QUIET_CONTEXT)
        self.assertTrue(wg.is_armed(self.state, "a1", NOW, ""))

    def test_post_tool_use_string_response_arms(self):
        payload = {"hook_event_name": "PostToolUse", "tool_name": "PowerShell", "agent_id": "a1",
                   "tool_input": {"command": "make"}, "tool_response": json.dumps(AUTO_MOVED)}
        result = wg.handle(payload, self.state, NOW)
        self.assertEqual(result["hookSpecificOutput"]["additionalContext"], wg.QUIET_CONTEXT)
        self.assertTrue(wg.is_armed(self.state, "a1", NOW, ""))

    def test_run_in_background_does_not_arm(self):
        payload = {"hook_event_name": "PostToolUse", "tool_name": "Bash", "agent_id": "a1",
                   "tool_input": {"command": "make", "run_in_background": True},
                   "tool_response": AUTO_MOVED}
        self.assertIsNone(wg.handle(payload, self.state, NOW))
        self.assertFalse(wg.is_armed(self.state, "a1", NOW, ""))

    def test_armed_monitor_denied(self):
        self.armed_agent()
        result = wg.handle(other("Monitor"), self.state, NOW)
        self.assertEqual(reason_of(result), wg.ARMED_REASON)

    def test_armed_sleep_tail_denied(self):
        self.armed_agent()
        result = wg.handle(shell("sleep 30; tail -n 5 log"), self.state, NOW)
        self.assertEqual(result["hookSpecificOutput"]["permissionDecision"], "deny")
        self.assertEqual(reason_of(result), wg.ARMED_REASON)

    def test_armed_timed_loop_allowed(self):
        self.armed_agent()
        self.assertIsNone(wg.handle(shell(TIMED_LOOP), self.state, NOW))

    def test_armed_unbounded_loop_denied_with_both_reasons(self):
        self.armed_agent()
        result = wg.handle(shell(UNTIL_LOOP), self.state, NOW)
        self.assertIn(wg.ARMED_REASON, reason_of(result))
        self.assertIn(wg.UNBOUNDED_REASON, reason_of(result))

    def test_armed_peek_allowed_and_still_armed(self):
        self.armed_agent()
        self.assertIsNone(wg.handle(shell("tail -n 5 log"), self.state, NOW))
        self.assertTrue(wg.is_armed(self.state, "a1", NOW, ""))

    def test_armed_real_shell_command_disarms(self):
        self.armed_agent()
        self.assertIsNone(wg.handle(shell("git status"), self.state, NOW))
        self.assertFalse(wg.is_armed(self.state, "a1", NOW, ""))

    def test_armed_edit_disarms(self):
        self.armed_agent()
        self.assertIsNone(wg.handle(other("Edit"), self.state, NOW))
        self.assertFalse(wg.is_armed(self.state, "a1", NOW, ""))

    def test_armed_read_keeps_armed(self):
        self.armed_agent()
        self.assertIsNone(wg.handle(other("Read"), self.state, NOW))
        self.assertTrue(wg.is_armed(self.state, "a1", NOW, ""))

    def test_armed_mcp_disarms(self):
        self.armed_agent()
        self.assertIsNone(wg.handle(other("mcp__plugin_bc-dev_al-mcp__al_build"), self.state, NOW))
        self.assertFalse(wg.is_armed(self.state, "a1", NOW, ""))

    def test_not_armed_monitor_silent(self):
        self.assertIsNone(wg.handle(other("Monitor"), self.state, NOW))

    def test_not_armed_unbounded_bash_wrapped_in_timeout(self):
        payload = shell(UNTIL_LOOP)
        payload["tool_input"].update({"description": "wait for done", "timeout": 120000})
        result, decision, rule = wg.decide(payload, self.state, NOW)
        out = result["hookSpecificOutput"]
        self.assertEqual((decision, rule), ("fix", "unbounded-bash"))
        self.assertNotIn("permissionDecision", out)
        self.assertEqual(out["hookEventName"], "PreToolUse")
        self.assertEqual(out["additionalContext"], wg.WRAP_CONTEXT)
        self.assertEqual(out["updatedInput"], {
            "command": "timeout 540 bash -c '" + UNTIL_LOOP + "'",
            "description": "wait for done",
            "timeout": 600000,
        })
        self.assertFalse(wg.is_unbounded("Bash", out["updatedInput"]["command"]))

    def test_background_command_untouched(self):
        for command in ("tail -f app.log", UNTIL_LOOP):
            payload = shell(command)
            payload["tool_input"]["run_in_background"] = True
            self.assertEqual(wg.decide(payload, self.state, NOW), (None, "", ""), command)
        payload = shell(PS_LOOP, tool="PowerShell")
        payload["tool_input"]["run_in_background"] = True
        self.assertIsNone(wg.handle(payload, self.state, NOW))

    def test_background_command_still_denied_when_armed(self):
        self.armed_agent()
        payload = shell("tail -f app.log")
        payload["tool_input"]["run_in_background"] = True
        result, decision, rule = wg.decide(payload, self.state, NOW)
        self.assertEqual((decision, rule), ("deny", "armed-wait"))
        self.assertEqual(reason_of(result), wg.ARMED_REASON)

    def test_only_the_loop_is_wrapped(self):
        command = "until curl -s localhost:5000; do sleep 5; done; dotnet test"
        wrapped, loop_only = wg.wrap_command(command)
        self.assertTrue(loop_only)
        self.assertEqual(
            wrapped, "timeout 540 bash -c 'until curl -s localhost:5000; do sleep 5; done'; dotnet test")
        result = wg.handle(shell(command), self.state, NOW)["hookSpecificOutput"]
        self.assertEqual(result["updatedInput"]["command"], wrapped)
        self.assertEqual(result["additionalContext"], wg.WRAP_CONTEXT)

    def test_ssh_then_follow_keeps_ssh_outside_and_no_stdin_script(self):
        command = "ssh host 'systemctl restart app' && tail -f app.log | grep -m1 ready\necho ok"
        wrapped, loop_only = wg.wrap_command(command)
        self.assertTrue(loop_only)
        self.assertEqual(wrapped, "ssh host 'systemctl restart app' && "
                         "timeout 540 bash -c 'tail -f app.log | grep -m1 ready'\necho ok")
        self.assertNotIn("<<", wrapped)

    def test_ssh_reading_stdin_before_loop(self):
        command = "ssh host; while true; do sleep 1; done; echo after"
        wrapped, _ = wg.wrap_command(command)
        self.assertEqual(
            wrapped, "ssh host; timeout 540 bash -c 'while true; do sleep 1; done'; echo after")

    def test_whole_command_wrapped_when_state_is_shared(self):
        for command in (
            "n=0; while [ $n -lt 3 ]; do n=$((n+1)); sleep 1; done",
            "until test -f x; do cd y; sleep 1; done; ls",
            "cat <<'EOF' > a\nx\nEOF\nwhile true; do sleep 1; done",
            "case $x in a) while true; do sleep 1; done;; esac",
        ):
            wrapped, loop_only = wg.wrap_command(command)
            self.assertFalse(loop_only, command)
            self.assertTrue(wrapped.startswith("timeout 540 bash -c '"), command)
            self.assertNotIn("<<'__", wrapped)
        result = wg.handle(shell("n=0; while true; do sleep 1; done"), self.state, NOW)
        self.assertEqual(result["hookSpecificOutput"]["additionalContext"], wg.WRAP_WHOLE_CONTEXT)

    def test_whole_command_wrapped_when_loop_reads_shell_state(self):
        for command in (
            "sleep 3 & while kill -0 $! 2>/dev/null; do sleep 1; done; echo finished",
            "false; while [ $? -ne 0 ]; do sleep 1; done; echo ok",
            "make & while jobs %1 >/dev/null; do sleep 1; done; echo ok",
            "make & until wait; do sleep 1; done; echo ok",
            "export X; while [ -z \"$X\" ]; do sleep 1; done; echo ok",
            "while kill -0 $$; do sleep 1; done; echo ok",
        ):
            wrapped, loop_only = wg.wrap_command(command)
            self.assertFalse(loop_only, command)
            self.assertEqual(wrapped, wg.bound(command), command)

    def test_timeout_bounds_only_its_own_statement(self):
        command = "timeout 5 curl -s x; while true; do sleep 1; done"
        self.assertTrue(wg.is_unbounded("Bash", command))
        self.assertFalse(wg.is_bounded_wait("Bash", command))
        self.assertEqual(wg.wrap_command(command)[0],
                         "timeout 5 curl -s x; timeout 540 bash -c 'while true; do sleep 1; done'")
        self.assertTrue(wg.is_unbounded("Bash", "timeout 5 cat x | while true; do sleep 1; done"))
        self.assertFalse(wg.is_unbounded(
            "Bash", "timeout 60 bash -c 'x; while true; do sleep 1; done'; echo ok"))

    def test_sleep_after_done_is_not_a_wait_loop(self):
        command = "while read l; do echo $l; done < f.txt; sleep 2"
        self.assertFalse(wg.is_unbounded("Bash", command))
        self.assertIsNone(wg.handle(shell(command), self.state, NOW))
        self.assertTrue(wg.is_unbounded(
            "Bash", "while read l; do echo $l; done < f.txt; while true; do sleep 1; done"))

    def test_top_segments(self):
        command = "a && b || c; d & e | f 2>&1\ng &> x; (h; i) # j; k"
        parts = [command[x:y].strip() for x, y in wg.top_segments(command)]
        self.assertEqual(parts, ["a", "b", "c", "d", "e | f 2>&1", "g &> x", "(h; i) # j; k"])
        self.assertIsNone(wg.top_segments("echo 'open"))
        self.assertIsNone(wg.top_segments('echo "$(date)"; while true; do sleep 1; done'))

    def test_still_waits_are_wrapped(self):
        for command in STILL_WAITS:
            result = wg.handle(shell(command), self.state, NOW)
            self.assertIn("updatedInput", result["hookSpecificOutput"], command)

    def test_not_armed_unbounded_powershell_denied_with_example(self):
        result, decision, rule = wg.decide(shell(PS_LOOP, tool="PowerShell"), self.state, NOW)
        self.assertEqual((decision, rule), ("deny", "unbounded-ps"))
        self.assertEqual(reason_of(result), wg.PS_UNBOUNDED_REASON)
        example = reason_of(result).rsplit("Example: ", 1)[1]
        self.assertIn("$deadline = (Get-Date).AddMinutes(9)", example)
        self.assertIn("-and (Get-Date) -lt $deadline)", example)
        self.assertFalse(wg.is_unbounded("PowerShell", example))

    def test_not_waits_silent_and_armed_state_kept_for_peeks(self):
        for command in NOT_WAITS:
            self.assertIsNone(wg.handle(shell(command), self.state, NOW), command)
        for command in ('grep -n "while" x.al', "cat src/Sleep/x.cs"):
            self.armed_agent()
            self.assertIsNone(wg.handle(shell(command), self.state, NOW), command)
            self.assertTrue(wg.is_armed(self.state, "a1", NOW, ""), command)
        for command in ("dotnet test --filter Sleep", 'python -c "import time; time.sleep(1)"'):
            self.armed_agent()
            self.assertIsNone(wg.handle(shell(command), self.state, NOW), command)

    def test_armed_rule(self):
        self.armed_agent()
        result, decision, rule = wg.decide(shell(UNTIL_LOOP), self.state, NOW)
        self.assertEqual((decision, rule), ("deny", "armed-wait"))
        result, decision, rule = wg.decide(other("Monitor"), self.state, NOW)
        self.assertEqual((decision, rule), ("deny", "armed-wait"))

    def test_agent_name(self):
        self.assertEqual(wg.agent_name({"agent_type": "bc-dev:al-developer"}), "al-developer")
        self.assertEqual(wg.agent_name({}), "main")

    def test_expired_arm_removed(self):
        wg.arm(self.state, "a1", NOW - 31 * 60, "")
        self.assertIsNone(wg.handle(other("Monitor"), self.state, NOW))
        self.assertFalse(os.path.exists(os.path.join(self.state, "a1.json")))

    def test_new_prompt_clears_arm(self):
        wg.arm(self.state, "a1", NOW, "p1")
        self.assertIsNone(wg.handle(other("Monitor", prompt_id="p2"), self.state, NOW))
        self.assertFalse(os.path.exists(os.path.join(self.state, "a1.json")))

    def test_no_agent_key_is_silent(self):
        payload = {"hook_event_name": "PreToolUse", "tool_name": "Monitor", "tool_input": {}}
        self.assertIsNone(wg.handle(payload, self.state, NOW))


class Hook(unittest.TestCase):
    def run_hook(self, event, state_dir, env_extra=None):
        env = dict(os.environ, DSC_WAIT_GUARD_DIR=state_dir, DSC_WAIT_GUARD_NO_TELEMETRY="1")
        env.update(env_extra or {})
        return subprocess.run(
            [sys.executable, os.path.join(HERE, "wait_guard.py"), "hook"],
            input=json.dumps(event).encode(), capture_output=True, env=env)

    def test_unbounded_loop_wrapped(self):
        with tempfile.TemporaryDirectory() as state:
            result = self.run_hook(shell(UNTIL_LOOP), state)
            self.assertEqual(result.returncode, 0, result.stderr)
            out = json.loads(result.stdout.decode())
            self.assertNotIn("permissionDecision", out["hookSpecificOutput"])
            self.assertEqual(out["hookSpecificOutput"]["updatedInput"]["timeout"], 600000)

    def test_powershell_unbounded_denied(self):
        with tempfile.TemporaryDirectory() as state:
            result = self.run_hook(shell(PS_LOOP, tool="PowerShell"), state)
            out = json.loads(result.stdout.decode())
            self.assertEqual(out["hookSpecificOutput"]["permissionDecision"], "deny")

    def test_wrapped_command_runs_in_bash(self):
        bash = shutil.which("bash")
        if not bash or not shutil.which("timeout", path=os.environ.get("PATH")):
            self.skipTest("bash or timeout not on PATH")
        command = "n=0; while [ $n -lt 2 ]; do n=$((n+1)); sleep 0; done; echo \"done $n\""
        run = subprocess.run([bash, "-c", wg.wrap_command(command)[0]], capture_output=True)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(run.stdout.decode().strip(), "done 2")

    def test_background_pid_loop_really_waits(self):
        bash = shutil.which("bash")
        if not bash or not shutil.which("timeout", path=os.environ.get("PATH")):
            self.skipTest("bash or timeout not on PATH")
        command = "sleep 2 & while kill -0 $! 2>/dev/null; do sleep 1; done; echo finished"
        started = time.monotonic()
        run = subprocess.run([bash, "-c", wg.wrap_command(command)[0]], capture_output=True)
        elapsed = time.monotonic() - started
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(run.stdout.decode().strip(), "finished")
        self.assertGreaterEqual(elapsed, 2.0)

    def test_single_quotes_inside_the_loop_survive(self):
        bash = shutil.which("bash")
        if not bash or not shutil.which("timeout", path=os.environ.get("PATH")):
            self.skipTest("bash or timeout not on PATH")
        command = ("until [ -f m ]; do echo 'it'\\''s \"q\" $x'; touch m; sleep 0; done; "
                   "echo 'after'; rm -f m")
        wrapped, loop_only = wg.wrap_command(command)
        self.assertTrue(loop_only)
        self.assertTrue(wrapped.endswith("; echo 'after'; rm -f m"), wrapped)
        with tempfile.TemporaryDirectory() as cwd:
            run = subprocess.run([bash, "-c", wrapped], capture_output=True, cwd=cwd)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(run.stdout.decode().splitlines(), ["it's \"q\" $x", "after"])

    def test_later_command_reads_real_stdin(self):
        bash = shutil.which("bash")
        if not bash or not shutil.which("timeout", path=os.environ.get("PATH")):
            self.skipTest("bash or timeout not on PATH")
        command = "until true; do sleep 0; done; cat -; echo end"
        wrapped, _ = wg.wrap_command(command)
        self.assertEqual(wrapped, "timeout 540 bash -c 'until true; do sleep 0; done'; cat -; echo end")
        whole, loop_only = wg.wrap_command("x=1; until true; do sleep 0; done; cat -; echo $x")
        self.assertFalse(loop_only)
        for script in (wrapped, whole):
            run = subprocess.run([bash, "-c", script], input=b"from-stdin\n", capture_output=True)
            self.assertEqual(run.returncode, 0, run.stderr)
            self.assertEqual(run.stdout.decode().split(), ["from-stdin", "end" if script is wrapped else "1"])

    def test_plain_command_silent(self):
        with tempfile.TemporaryDirectory() as state:
            result = self.run_hook(shell("git status"), state)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.decode().strip(), "")

    def test_invalid_stdin_exits_zero_silently(self):
        with tempfile.TemporaryDirectory() as state:
            env = dict(os.environ, DSC_WAIT_GUARD_DIR=state)
            result = subprocess.run(
                [sys.executable, os.path.join(HERE, "wait_guard.py"), "hook"],
                input=b"not json", capture_output=True, env=env)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.decode().strip(), "")


if __name__ == "__main__":
    unittest.main()
