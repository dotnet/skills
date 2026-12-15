# Waiting for a long command

- Run a long command (`dotnet build`, `dotnet test`, `dotnet publish`, `gh run watch`) in the foreground with a timeout that fits it.
- If the harness moves it to the background and says you will be notified when it completes: end your turn with no tool call. No `Monitor`, no `sleep`, no re-reading its output file. You are resumed with the result; write your report then.
- If the tool result says the command is terminated at your final response, or that you must wait before you reply: wait once with one bounded foreground loop, `timeout 540 bash -c 'until <done check>; do sleep 10; done'`.
- `run_in_background` is for work you can start and forget, not for a result you need next.
- A wait loop always has a time limit (`timeout <seconds> bash -c '<loop>'`; in PowerShell a deadline in the loop condition). A wait that hits its limit is stuck: report it, do not start it again.
- The plugin's `tools/wait-guard` enforces this: it denies a monitor, a sleep or a poll while a moved command is running. A Bash wait loop without a time limit is wrapped in `timeout 540 bash` (only the loop); a PowerShell loop without a deadline is denied.
