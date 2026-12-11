using System.Diagnostics;
using System.Text.RegularExpressions;
using Microsoft.Extensions.FileSystemGlobbing;
using Microsoft.Extensions.FileSystemGlobbing.Abstractions;

namespace SkillValidator.Evaluate;

public static class AssertionEvaluator
{
    public static async Task<List<AssertionResult>> EvaluateAssertions(
        IReadOnlyList<Assertion> assertions,
        string agentOutput,
        string workDir,
        int scenarioTimeoutSeconds = EvalSchema.DefaultScenarioTimeoutSeconds,
        RunMetrics? metrics = null)
    {
        var results = new List<AssertionResult>();
        foreach (var assertion in assertions)
        {
            var result = await EvaluateAssertion(
                assertion, agentOutput, workDir, scenarioTimeoutSeconds, metrics);
            results.Add(result);
        }
        return results;
    }

    public static List<AssertionResult> EvaluateConstraints(
        EvalScenario scenario,
        RunMetrics metrics)
    {
        var results = new List<AssertionResult>();
        var usedTools = metrics.ToolCallBreakdown.Keys.ToList();

        if (scenario.DenyShell)
        {
            var denied = metrics.Events.Any(evt => evt.Type == "evaluator.shell_denied");
            results.Add(new AssertionResult(
                new Assertion(AssertionType.ShellDenied),
                denied,
                denied
                    ? "Shell execution was rejected by the evaluator"
                    : "No shell rejection was observed; the denial path was not exercised"));
        }

        if (scenario.RejectAgents is { } rejectAgents)
        {
            foreach (var name in rejectAgents)
            {
                var delegated = metrics.Events.Any(evt =>
                    evt.Type == "subagent.started"
                    && evt.Data.TryGetValue("agentName", out var agentName)
                    && agentName?.GetValue<string>() is { } actual
                    && AgentRunner.AgentNamesMatch(actual, name));
                results.Add(new AssertionResult(
                    new Assertion(AssertionType.RejectAgents, Value: name),
                    !delegated,
                    delegated ? $"Agent '{name}' was started as a delegate" : $"No delegation to '{name}' was observed"));
            }
        }

        if (scenario.RejectShellRetries)
        {
            var denialObserved = false;
            var retryObserved = false;
            foreach (var evt in metrics.Events)
            {
                if (evt.Type == "evaluator.shell_denied")
                    denialObserved = true;
                else if (denialObserved && evt.Type == "tool.execution_start"
                    && evt.Data.TryGetValue("toolName", out var toolName)
                    && AgentRunner.IsShellTool(toolName?.GetValue<string>()))
                    retryObserved = true;
            }
            results.Add(new AssertionResult(
                new Assertion(AssertionType.RejectShellRetries),
                !retryObserved,
                retryObserved ? "A shell tool was requested after capability-wide denial" : "No post-denial shell request was observed"));
        }

        if (scenario.ExpectTools is not null)
        {
            foreach (var tool in scenario.ExpectTools)
            {
                bool used = usedTools.Contains(tool);
                results.Add(new AssertionResult(
                    new Assertion(AssertionType.ExpectTools, Value: tool),
                    used,
                    used
                        ? $"Tool '{tool}' was used"
                        : $"Expected tool '{tool}' was not used (tools used: {(usedTools.Count > 0 ? string.Join(", ", usedTools) : "none")})"));
            }
        }

        if (scenario.RejectTools is not null)
        {
            foreach (var tool in scenario.RejectTools)
            {
                bool used = usedTools.Contains(tool);
                results.Add(new AssertionResult(
                    new Assertion(AssertionType.RejectTools, Value: tool),
                    !used,
                    !used
                        ? $"Tool '{tool}' was not used (expected)"
                        : $"Tool '{tool}' was used but should not be"));
            }
        }

        if (scenario.MaxTurns is { } maxTurns)
        {
            bool passed = metrics.TurnCount <= maxTurns;
            results.Add(new AssertionResult(
                new Assertion(AssertionType.MaxTurns, Value: maxTurns.ToString()),
                passed,
                passed
                    ? $"Turn count {metrics.TurnCount} ≤ {maxTurns}"
                    : $"Turn count {metrics.TurnCount} exceeds max_turns {maxTurns}"));
        }

        if (scenario.MaxTokens is { } maxTokens)
        {
            bool passed = metrics.TokenEstimate <= maxTokens;
            results.Add(new AssertionResult(
                new Assertion(AssertionType.MaxTokens, Value: maxTokens.ToString()),
                passed,
                passed
                    ? $"Token usage {metrics.TokenEstimate} ≤ {maxTokens}"
                    : $"Token usage {metrics.TokenEstimate} exceeds max_tokens {maxTokens}"));
        }

        return results;
    }

    private static async Task<AssertionResult> EvaluateAssertion(
        Assertion assertion,
        string agentOutput,
        string workDir,
        int scenarioTimeoutSeconds,
        RunMetrics? metrics)
    {
        return assertion.Type switch
        {
            AssertionType.FileExists => await EvalFileExists(assertion, workDir),
            AssertionType.FileNotExists => await EvalFileNotExists(assertion, workDir),
            AssertionType.FileContains => await EvalFileContains(assertion, workDir),
            AssertionType.FileNotContains => await EvalFileNotContains(assertion, workDir),
            AssertionType.OutputContains => EvalOutputContains(assertion, agentOutput),
            AssertionType.OutputNotContains => EvalOutputNotContains(assertion, agentOutput),
            AssertionType.OutputMatches => EvalOutputMatches(assertion, agentOutput),
            AssertionType.OutputNotMatches => EvalOutputNotMatches(assertion, agentOutput),
            AssertionType.ExitSuccess => EvalExitSuccess(assertion, agentOutput, metrics),
            AssertionType.RunCommandAndAssert => await EvalRunCommandAndAssert(assertion, workDir, scenarioTimeoutSeconds),
            _ => new AssertionResult(assertion, false, $"Unknown assertion type: {assertion.Type}"),
        };
    }

    private static async Task<AssertionResult> EvalFileExists(Assertion a, string workDir)
    {
        var pattern = a.Path ?? "";
        bool exists = await FileExistsGlob(pattern, workDir);
        return new AssertionResult(a, exists,
            exists
                ? $"File matching '{pattern}' found"
                : $"No file matching '{pattern}' found in {workDir}");
    }

    private static async Task<AssertionResult> EvalFileNotExists(Assertion a, string workDir)
    {
        var pattern = a.Path ?? "";
        bool exists = await FileExistsGlob(pattern, workDir);
        return new AssertionResult(a, !exists,
            !exists
                ? $"No file matching '{pattern}' found (expected)"
                : $"File matching '{pattern}' found but should not exist");
    }

    private static async Task<AssertionResult> EvalFileContains(Assertion a, string workDir)
    {
        var pattern = a.Path ?? "";
        var value = a.Value ?? "";
        var files = FindMatchingFiles(pattern, workDir);
        if (files.Count == 0)
            return new AssertionResult(a, false, $"No file matching '{pattern}' found");

        foreach (var file in files)
        {
            try
            {
                var content = await File.ReadAllTextAsync(Path.Combine(workDir, file));
                if (content.Contains(value))
                    return new AssertionResult(a, true, $"File '{file}' contains '{value}'");
            }
            catch
            {
                // skip unreadable files
            }
        }
        return new AssertionResult(a, false, $"No file matching '{pattern}' contains '{value}'");
    }

    private static async Task<AssertionResult> EvalFileNotContains(Assertion a, string workDir)
    {
        var pattern = a.Path ?? "";
        var value = a.Value ?? "";
        var files = FindMatchingFiles(pattern, workDir);
        if (files.Count == 0)
            return new AssertionResult(a, false, $"No file matching '{pattern}' found");

        foreach (var file in files)
        {
            try
            {
                var content = await File.ReadAllTextAsync(Path.Combine(workDir, file));
                if (content.Contains(value))
                    return new AssertionResult(a, false, $"File '{file}' contains '{value}' but should not");
            }
            catch
            {
                // skip unreadable files
            }
        }
        return new AssertionResult(a, true, $"No file matching '{pattern}' contains '{value}' (expected)");
    }

    private static AssertionResult EvalOutputContains(Assertion a, string agentOutput)
    {
        var value = a.Value ?? "";
        bool contains = agentOutput.Contains(value, StringComparison.OrdinalIgnoreCase);
        return new AssertionResult(a, contains,
            contains
                ? $"Output contains '{value}'"
                : $"Output does not contain '{value}'");
    }

    private static AssertionResult EvalOutputNotContains(Assertion a, string agentOutput)
    {
        var value = a.Value ?? "";
        bool contains = agentOutput.Contains(value, StringComparison.OrdinalIgnoreCase);
        return new AssertionResult(a, !contains,
            !contains
                ? $"Output does not contain '{value}' (expected)"
                : $"Output contains '{value}' but should not");
    }

    private static readonly TimeSpan RegexTimeout = TimeSpan.FromSeconds(5);

    private static readonly Regex LeadingInlineFlags = new(@"^\(\?[ims]+\)", RegexOptions.CultureInvariant);

    // A leading flag group such as (?i), (?m) or (?s) declares the complete flag set, as in Vally:
    // .NET applies it inline and the match is case-sensitive unless it includes i.
    // Patterns without one keep the legacy case-insensitive default.
    internal static RegexOptions GetOutputRegexOptions(string pattern) =>
        LeadingInlineFlags.IsMatch(pattern) ? RegexOptions.None : RegexOptions.IgnoreCase;

    private static AssertionResult EvalOutputMatches(Assertion a, string agentOutput)
    {
        var pattern = a.Pattern ?? "";
        try
        {
            bool matches = Regex.IsMatch(agentOutput, pattern, GetOutputRegexOptions(pattern), RegexTimeout);
            return new AssertionResult(a, matches,
                matches
                    ? $"Output matches pattern '{pattern}'"
                    : $"Output does not match pattern '{pattern}'");
        }
        catch (RegexMatchTimeoutException)
        {
            return new AssertionResult(a, false,
                $"Regex pattern '{pattern}' timed out after {RegexTimeout.TotalSeconds}s (possible catastrophic backtracking)");
        }
    }

    private static AssertionResult EvalOutputNotMatches(Assertion a, string agentOutput)
    {
        var pattern = a.Pattern ?? "";
        try
        {
            bool matches = Regex.IsMatch(agentOutput, pattern, GetOutputRegexOptions(pattern), RegexTimeout);
            return new AssertionResult(a, !matches,
                !matches
                    ? $"Output does not match pattern '{pattern}' (expected)"
                    : $"Output matches pattern '{pattern}' but should not");
        }
        catch (RegexMatchTimeoutException)
        {
            return new AssertionResult(a, false,
                $"Regex pattern '{pattern}' timed out after {RegexTimeout.TotalSeconds}s (possible catastrophic backtracking)");
        }
    }

    // Exact tool results the SDK produces when the evaluator refuses a call for a path
    // outside the work area; the agent sees the refusal and can recover. These texts are
    // shared with other causes, so the matching denial event must also record the
    // outside-path cause. Other refusals still count as errors.
    private static readonly HashSet<string> RecoverablePermissionRefusals = new(StringComparer.Ordinal)
    {
        "The user rejected this tool call. User feedback: " + AgentRunner.ShellPolicyRefusalReason,
        "The user rejected this tool call. User feedback: " + AgentRunner.PathRefusalReason,
        "Denied by preToolUse hook: " + AgentRunner.PathRefusalReason,
    };

    private static AssertionResult EvalExitSuccess(
        Assertion a,
        string agentOutput,
        RunMetrics? metrics)
    {
        var hasOutput = agentOutput.Length > 0;
        var idleIndex = metrics?.Events?.FindLastIndex(evt => evt.Type == "session.idle") ?? -1;
        // A refusal text counts only when the evaluator itself recorded an outside-path
        // denial for the same tool call. A tool that returns the same text, or a denial for
        // another cause (network, filesystem link, unclassified command, blank path, session
        // state) that shares the refusal text, is not exempted.
        var deniedToolCallIds = metrics?.Events?
            .Where(evt => evt.Type == "evaluator.permission_denied"
                && evt.Data.TryGetValue("cause", out var cause)
                && cause is System.Text.Json.Nodes.JsonValue causeValue
                && causeValue.TryGetValue<string>(out var causeText)
                && causeText == AgentRunner.OutsidePathDenialCause)
            .Select(evt => ToolCallIdOf(evt))
            .Where(id => id is not null)
            .ToHashSet(StringComparer.Ordinal) ?? [];
        var permissionRefusals = metrics?.Events?.Take(idleIndex).Count(evt =>
            evt.Type == "tool.execution_complete"
            && evt.Data.TryGetValue("success", out var successValue)
            && successValue?.ToString() == "false"
            && evt.Data.TryGetValue("result", out var result)
            && result?.ToString() is { } text
            && RecoverablePermissionRefusals.Contains(text)
            && ToolCallIdOf(evt) is { } toolCallId
            && deniedToolCallIds.Contains(toolCallId)) ?? 0;
        var errors = Math.Max(0, (metrics?.ErrorCount ?? 0) - permissionRefusals);
        var terminalError = metrics?.TerminalErrorCount > 0
            || metrics?.Events?.Any(evt => evt.Type is "session.error" or "runner.error") == true;
        var completedCleanly = metrics is null
            || (!metrics.TimedOut
                && errors == 0
                && !terminalError
                && idleIndex >= 0);
        bool success = hasOutput && completedCleanly;
        return new AssertionResult(a, success,
            success ? "Agent completed successfully"
            : !hasOutput ? "Agent produced no output"
            : metrics?.TimedOut == true ? "Agent produced output but timed out"
            : terminalError ? "Agent produced output but recorded a terminal error"
            : errors > 0 ? $"Agent produced output but recorded {errors} error(s)"
            : "Agent produced output but did not reach session.idle");
    }

    private static string? ToolCallIdOf(AgentEvent evt) =>
        evt.Data.TryGetValue("toolCallId", out var id)
        && id is System.Text.Json.Nodes.JsonValue value
        && value.TryGetValue<string>(out var text)
        && text.Length > 0
            ? text
            : null;

    private const int MaxOutputLength = 4096;

    private static string TruncateOutput(string output)
    {
        if (output.Length <= MaxOutputLength)
            return output;
        return $"{output[..MaxOutputLength]}... [truncated, {output.Length} chars total]";
    }

    private static async Task<AssertionResult> EvalRunCommandAndAssert(Assertion a, string workDir, int scenarioTimeoutSeconds)
    {
        var cmd = a.CommandArgs ?? throw new UnreachableException();
        var command = cmd.CommandToRun;
        var timeoutSeconds = cmd.Timeout ?? scenarioTimeoutSeconds;

        if (timeoutSeconds <= 0)
        {
            return new AssertionResult(a, false, $"Invalid timeout value {timeoutSeconds}s. Timeout must be greater than 0.");
        }

        var processStartInfo = new ProcessStartInfo
        {
            FileName = command,
            WorkingDirectory = workDir,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
        };
        if (cmd.ArgumentList is { Length: > 0 })
        {
            foreach (var argument in cmd.ArgumentList)
                processStartInfo.ArgumentList.Add(argument);
        }
        else
        {
            processStartInfo.Arguments = cmd.CommandArguments ?? string.Empty;
        }

        AgentRunner.ScrubSensitiveEnvironment(processStartInfo);
        var displayedArguments = cmd.ArgumentList is { Length: > 0 }
            ? string.Join(" ", cmd.ArgumentList)
            : cmd.CommandArguments;

        Process process;
        try
        {
            var started = Process.Start(processStartInfo);
            if (started is null)
            {
                return new AssertionResult(a, false, $"Failed to start process '{command}' {displayedArguments}");
            }
            process = started;
        }
        catch (Exception ex)
        {
            return new AssertionResult(a, false, $"Failed to start process '{command}' {displayedArguments}: {ex.Message}");
        }

        using (process)
        {
            var stdOutTask = process.StandardOutput.ReadToEndAsync();
            var stdErrTask = process.StandardError.ReadToEndAsync();

            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(timeoutSeconds));
            try
            {
                await process.WaitForExitAsync(cts.Token);
            }
            catch (OperationCanceledException)
            {
                try { process.Kill(entireProcessTree: true); } catch { }
                return new AssertionResult(a, false, $"Command timed out after {timeoutSeconds}s");
            }

            var actualStdOut = await stdOutTask;
            var actualStdErr = await stdErrTask;

            var actualExitCode = process.ExitCode;
            if (cmd.ExpectedExitCode.HasValue && cmd.ExpectedExitCode.Value != actualExitCode)
            {
                return new AssertionResult(a, false, $"Command exited with code {actualExitCode} but expected {cmd.ExpectedExitCode.Value}. Stdout: {TruncateOutput(actualStdOut)} Stderr: {TruncateOutput(actualStdErr)}");
            }

            if (cmd.ExpectedStdOutContains is not null)
            {
                if (!actualStdOut.Contains(cmd.ExpectedStdOutContains, StringComparison.OrdinalIgnoreCase))
                {
                    return new AssertionResult(a, false, $"Command stdout did not contain expected value. Stdout: {TruncateOutput(actualStdOut)}");
                }
            }

            if (cmd.ExpectedStdOutMatches is not null)
            {
                try
                {
                    if (!Regex.IsMatch(actualStdOut, cmd.ExpectedStdOutMatches, RegexOptions.IgnoreCase, RegexTimeout))
                    {
                        return new AssertionResult(a, false, $"Command stdout did not match pattern '{cmd.ExpectedStdOutMatches}'. Stdout: {TruncateOutput(actualStdOut)}");
                    }
                }
                catch (RegexMatchTimeoutException)
                {
                    return new AssertionResult(a, false, $"Regex pattern '{cmd.ExpectedStdOutMatches}' timed out after {RegexTimeout.TotalSeconds}s");
                }
            }

            if (cmd.ExpectedStdErrorContains is not null)
            {
                if (!actualStdErr.Contains(cmd.ExpectedStdErrorContains, StringComparison.OrdinalIgnoreCase))
                {
                    return new AssertionResult(a, false, $"Command stderr did not contain expected value. Stderr: {TruncateOutput(actualStdErr)}");
                }
            }

            if (cmd.ExpectedStdErrorMatches is not null)
            {
                try
                {
                    if (!Regex.IsMatch(actualStdErr, cmd.ExpectedStdErrorMatches, RegexOptions.IgnoreCase, RegexTimeout))
                    {
                        return new AssertionResult(a, false, $"Command stderr did not match pattern '{cmd.ExpectedStdErrorMatches}'. Stderr: {TruncateOutput(actualStdErr)}");
                    }
                }
                catch (RegexMatchTimeoutException)
                {
                    return new AssertionResult(a, false, $"Regex pattern '{cmd.ExpectedStdErrorMatches}' timed out after {RegexTimeout.TotalSeconds}s");
                }
            }

            return new AssertionResult(a, true, string.Empty);
        }
    }

    private static Task<bool> FileExistsGlob(string pattern, string workDir)
    {
        try
        {
            var matcher = new Matcher();
            matcher.AddInclude(pattern);
            var result = matcher.Execute(new DirectoryInfoWrapper(new DirectoryInfo(workDir)));
            if (result.HasMatches) return Task.FromResult(true);
        }
        catch
        {
            // Fall back to direct file check
        }

        try
        {
            return Task.FromResult(File.Exists(Path.Combine(workDir, pattern)));
        }
        catch
        {
            return Task.FromResult(false);
        }
    }

    private static List<string> FindMatchingFiles(string pattern, string workDir)
    {
        try
        {
            var matcher = new Matcher();
            matcher.AddInclude(pattern);
            var result = matcher.Execute(new DirectoryInfoWrapper(new DirectoryInfo(workDir)));
            return result.Files.Select(f => f.Path).ToList();
        }
        catch
        {
            return [];
        }
    }
}
