using System.Text.Json.Nodes;
using GitHub.Copilot;
using SkillValidator.Evaluate;
using SkillValidator.Shared;

namespace SkillValidator.Tests;

[TestClass]
public class EvaluateAssertionsTests
{
    private const string WorkDir = "C:\\temp\\test-workdir";

    [TestMethod]
    public async Task OutputContainsPassesWhenValueIsPresent()
    {
        var assertions = new List<Assertion> { new(AssertionType.OutputContains, Value: "hello") };
        var results = await AssertionEvaluator.EvaluateAssertions(assertions, "hello world", WorkDir);
        Assert.IsTrue(results[0].Passed);
    }

    [TestMethod]
    public async Task OutputContainsIsCaseInsensitive()
    {
        var assertions = new List<Assertion> { new(AssertionType.OutputContains, Value: "Hello") };
        var results = await AssertionEvaluator.EvaluateAssertions(assertions, "HELLO WORLD", WorkDir);
        Assert.IsTrue(results[0].Passed);
    }

    [TestMethod]
    public async Task OutputContainsFailsWhenValueIsMissing()
    {
        var assertions = new List<Assertion> { new(AssertionType.OutputContains, Value: "missing") };
        var results = await AssertionEvaluator.EvaluateAssertions(assertions, "hello world", WorkDir);
        Assert.IsFalse(results[0].Passed);
    }

    [TestMethod]
    public async Task OutputMatchesPassesWhenPatternMatches()
    {
        var assertions = new List<Assertion> { new(AssertionType.OutputMatches, Pattern: "\\d{3}-\\d{4}") };
        var results = await AssertionEvaluator.EvaluateAssertions(assertions, "Call 555-1234", WorkDir);
        Assert.IsTrue(results[0].Passed);
    }

    [TestMethod]
    public async Task OutputMatchesFailsWhenPatternDoesNotMatch()
    {
        var assertions = new List<Assertion> { new(AssertionType.OutputMatches, Pattern: "^exact$") };
        var results = await AssertionEvaluator.EvaluateAssertions(assertions, "not exact match", WorkDir);
        Assert.IsFalse(results[0].Passed);
    }

    [TestMethod]
    [DataRow("ERROR", "error", true)]
    [DataRow("(?i)ERROR", "error", true)]
    [DataRow("(?m)^ERROR$", "error", false)]
    [DataRow("(?m)^ERROR$", "ERROR", true)]
    [DataRow("(?s)(?<v>\\w+) == \\k<v>", "x == X", false)]
    [DataRow("(?s)(?<v>\\w+) == \\k<v>", "x == x", true)]
    [DataRow("(?is)(?<v>\\w+) == \\k<v>", "x == X", true)]
    public async Task OutputMatchesIgnoresCaseUnlessLeadingFlagsOmitIt(string pattern, string output, bool expected)
    {
        var assertions = new List<Assertion>
        {
            new(AssertionType.OutputMatches, Pattern: pattern),
            new(AssertionType.OutputNotMatches, Pattern: pattern),
        };
        var results = await AssertionEvaluator.EvaluateAssertions(assertions, output, WorkDir);
        Assert.AreEqual(expected, results[0].Passed);
        Assert.AreEqual(!expected, results[1].Passed);
    }

    [TestMethod]
    public async Task ExitSuccessPassesWithNonEmptyOutput()
    {
        var assertions = new List<Assertion> { new(AssertionType.ExitSuccess) };
        var results = await AssertionEvaluator.EvaluateAssertions(assertions, "some output", WorkDir);
        Assert.IsTrue(results[0].Passed);
    }

    [TestMethod]
    public async Task ExitSuccessFailsWithEmptyOutput()
    {
        var assertions = new List<Assertion> { new(AssertionType.ExitSuccess) };
        var results = await AssertionEvaluator.EvaluateAssertions(assertions, "", WorkDir);
        Assert.IsFalse(results[0].Passed);
    }

    [TestMethod]
    public async Task ExitSuccessFailsWhenRunTimedOutAfterOutput()
    {
        var metrics = new RunMetrics
        {
            TimedOut = true,
            AgentOutput = "partial output",
            Events = [new AgentEvent("assistant.message", 0, [])],
        };

        var results = await AssertionEvaluator.EvaluateAssertions(
            [new Assertion(AssertionType.ExitSuccess)],
            metrics.AgentOutput,
            WorkDir,
            metrics: metrics);

        Assert.IsFalse(results[0].Passed);
        Assert.Contains("timed out", results[0].Message);
    }

    [TestMethod]
    public async Task ExitSuccessFailsWhenRunRecordedErrorAfterOutput()
    {
        var metrics = new RunMetrics
        {
            ErrorCount = 1,
            AgentOutput = "partial output",
            Events = [new AgentEvent("session.idle", 0, [])],
        };

        var results = await AssertionEvaluator.EvaluateAssertions(
            [new Assertion(AssertionType.ExitSuccess)],
            metrics.AgentOutput,
            WorkDir,
            metrics: metrics);

        Assert.IsFalse(results[0].Passed);
        Assert.Contains("recorded 1 error", results[0].Message);
    }

    [TestMethod]
    public async Task ExitSuccessFailsAfterUnsuccessfulToolCompletionAndIdle()
    {
        var events = new List<AgentEvent>
        {
            new(
                "tool.execution_complete",
                0,
                new Dictionary<string, JsonNode?>
                {
                    ["success"] = JsonValue.Create(false),
                    ["result"] = JsonValue.Create("command failed"),
                }),
            new("session.idle", 1, []),
        };
        var metrics = MetricsCollector.CollectMetrics(
            events, "partial output", 1000, "/tmp/work");

        var results = await AssertionEvaluator.EvaluateAssertions(
            [new Assertion(AssertionType.ExitSuccess)],
            "partial output",
            "/tmp/work",
            metrics: metrics);

        Assert.IsFalse(results[0].Passed);
        Assert.Contains("recorded 1 error", results[0].Message);
    }

    private const string ShellRefusal =
        "The user rejected this tool call. User feedback: Path outside allowed directories, network access requested, or command not allowlisted";
    private const string HookRefusal = "Denied by preToolUse hook: Path outside allowed directories";
    private const string FileToolRefusal =
        "The user rejected this tool call. User feedback: Path outside allowed directories";

    [TestMethod]
    [DataRow(false, false, true, true, ShellRefusal)]
    [DataRow(true, false, true, false, ShellRefusal)]
    [DataRow(false, true, true, false, ShellRefusal)]
    [DataRow(false, false, false, false, ShellRefusal)]
    [DataRow(false, false, true, true, HookRefusal)]
    [DataRow(true, false, true, false, HookRefusal)]
    [DataRow(false, false, true, true, FileToolRefusal)]
    [DataRow(false, false, true, false, "Denied by a different source: Path outside allowed directories")]
    [DataRow(false, false, true, false, "The user rejected this tool call. User feedback: Network access is not allowed during evaluation")]
    [DataRow(false, false, true, false, "The user rejected this tool call. User feedback: MCP server or tool is not allowed")]
    [DataRow(false, false, true, false, "The user rejected this tool call. User feedback: Unsupported permission request during evaluation")]
    [DataRow(false, false, true, false, "The user rejected this tool call. User feedback: All shell execution is denied by evaluation policy; file tools retain their existing permissions")]
    [DataRow(false, false, true, false, "Denied by preToolUse hook: Session state is reserved for the evaluator")]
    [DataRow(false, false, true, false, "Denied by preToolUse hook: Offline workflow inputs and resources are read-only; only result.json may be written")]
    [DataRow(false, false, true, false, HookRefusal + " (spoofed suffix)")]
    public async Task ExitSuccessIgnoresOnlyRecoveredPermissionRefusals(
        bool commandFailed, bool fatalError, bool idleAfterRefusal, bool expectedPass, string refusal)
    {
        var events = new List<AgentEvent>
        {
            new("evaluator.permission_denied", 0, new Dictionary<string, JsonNode?>
            {
                ["cause"] = JsonValue.Create(AgentRunner.OutsidePathDenialCause),
                ["toolCallId"] = JsonValue.Create("call-1"),
            }),
            new("tool.execution_complete", 0, new Dictionary<string, JsonNode?>
            {
                ["toolCallId"] = JsonValue.Create("call-1"),
                ["success"] = JsonValue.Create(false),
                ["result"] = JsonValue.Create(refusal),
            }),
            new("tool.execution_complete", 1, new Dictionary<string, JsonNode?>
            {
                ["success"] = JsonValue.Create(!commandFailed),
                ["result"] = JsonValue.Create(commandFailed ? "command exited with code 1" : "source read"),
            }),
        };
        if (fatalError)
            events.Add(new("session.error", 2, []));
        if (idleAfterRefusal)
            events.Add(new("session.idle", 3, []));
        else
            events.Insert(0, new("session.idle", 0, []));
        var metrics = MetricsCollector.CollectMetrics(events, "complete output", 1000, WorkDir);

        var results = await AssertionEvaluator.EvaluateAssertions(
            [new Assertion(AssertionType.ExitSuccess)], metrics.AgentOutput, WorkDir, metrics: metrics);

        Assert.AreEqual(expectedPass, results[0].Passed);
        Assert.AreEqual(1 + (commandFailed ? 1 : 0) + (fatalError ? 1 : 0), metrics.ErrorCount);
    }

    [TestMethod]
    [DataRow(null, "call-1", AgentRunner.OutsidePathDenialCause)]
    [DataRow("call-2", "call-1", AgentRunner.OutsidePathDenialCause)]
    [DataRow("call-1", null, AgentRunner.OutsidePathDenialCause)]
    [DataRow("call-1", "call-1", null)]
    [DataRow("call-1", "call-1", "")]
    [DataRow("call-1", "call-1", AgentRunner.SessionStateDenialCause)]
    public async Task ExitSuccessCountsRefusalTextWithoutMatchingEvaluatorDenial(
        string? deniedToolCallId, string? completedToolCallId, string? cause)
    {
        var events = new List<AgentEvent>();
        if (deniedToolCallId is not null)
        {
            var denial = new Dictionary<string, JsonNode?>
            {
                ["toolCallId"] = JsonValue.Create(deniedToolCallId),
            };
            if (cause is not null)
                denial["cause"] = JsonValue.Create(cause);
            events.Add(new("evaluator.permission_denied", 0, denial));
        }
        var completion = new Dictionary<string, JsonNode?>
        {
            ["success"] = JsonValue.Create(false),
            ["result"] = JsonValue.Create(HookRefusal),
        };
        if (completedToolCallId is not null)
            completion["toolCallId"] = JsonValue.Create(completedToolCallId);
        events.Add(new("tool.execution_complete", 1, completion));
        events.Add(new("session.idle", 2, []));
        var metrics = MetricsCollector.CollectMetrics(events, "complete output", 1000, WorkDir);

        var results = await AssertionEvaluator.EvaluateAssertions(
            [new Assertion(AssertionType.ExitSuccess)], metrics.AgentOutput, WorkDir, metrics: metrics);

        Assert.IsFalse(results[0].Passed);
        Assert.Contains("recorded 1 error", results[0].Message);
    }

    [TestMethod]
    [DataRow("shell-outside", true)]
    [DataRow("dotnet-outside", true)]
    [DataRow("read-outside", true)]
    [DataRow("write-outside", true)]
    [DataRow("shell-url", false)]
    [DataRow("shell-url-and-outside", false)]
    [DataRow("shell-link", false)]
    [DataRow("shell-unclassified", false)]
    [DataRow("read-blank", false)]
    [DataRow("read-session-state", false)]
    [DataRow("write-session-state", false)]
    public async Task ExitSuccessForgivesOnlyRealOutsidePathDenials(string scenario, bool expectedPass)
    {
        var workDir = Path.GetFullPath(Path.Combine(Path.GetTempPath(), "exit-success-work"));
        var outside = Path.GetFullPath(Path.Combine(workDir, "..", "secret.txt"));
        PermissionRequestShell Shell(string command, string[] paths, string[]? urls = null) => new()
        {
            CanOfferSessionApproval = false,
            Commands = [],
            FullCommandText = command,
            HasWriteFileRedirection = false,
            Intention = "Inspect",
            PossiblePaths = paths,
            PossibleUrls = [.. (urls ?? []).Select(u => new PermissionRequestShellPossibleUrl { Url = u })],
            ToolCallId = "call-1",
        };
        PermissionRequestRead Read(string path) => new()
        {
            Kind = "read", Path = path, Intention = "Read", ToolCallId = "call-1",
        };
        PermissionRequestWrite Write(string path) => new()
        {
            Kind = "write", CanOfferSessionApproval = false, FileName = path, Diff = "+x",
            Intention = "Write", ToolCallId = "call-1",
        };
        PermissionRequest request = scenario switch
        {
            "shell-outside" => Shell($"cat \"{outside}\"", [outside]),
            "dotnet-outside" => Shell($"dotnet build \"{outside}\"", []),
            "read-outside" => Read(outside),
            "write-outside" => Write(outside),
            "shell-url" => Shell("curl https://example.test/data", [], ["https://example.test/data"]),
            "shell-url-and-outside" => Shell($"curl https://example.test -o \"{outside}\"", [outside], ["https://example.test"]),
            "shell-link" => Shell("ln -s ../secret.txt link.txt", [Path.Combine(workDir, "link.txt")]),
            "shell-unclassified" => Shell("mystery-tool --run", []),
            "read-blank" => Read(" "),
            "read-session-state" => Read("session-state/events.jsonl"),
            "write-session-state" => Write("session-state/events.jsonl"),
            _ => throw new ArgumentOutOfRangeException(nameof(scenario)),
        };

        var denials = new List<Dictionary<string, JsonNode?>>();
        var config = await AgentRunner.BuildSessionConfig(
            null, null, "gpt-4.1", workDir,
            onPermissionDenied: (r, cause) => denials.Add(AgentRunner.DescribePermissionDenial(r, cause)));
        var decision = await config.OnPermissionRequest!(request, null!);
        Assert.AreEqual("reject", decision.Kind);
        var denial = Assert.ContainsSingle(denials);

        // The SDK returns this text to the agent for an evaluator rejection.
        var refusal = "The user rejected this tool call. User feedback: "
            + (request is PermissionRequestShell ? AgentRunner.ShellPolicyRefusalReason : AgentRunner.PathRefusalReason);
        var events = new List<AgentEvent>
        {
            new("evaluator.permission_denied", 0, denial),
            new("tool.execution_complete", 1, new Dictionary<string, JsonNode?>
            {
                ["toolCallId"] = JsonValue.Create("call-1"),
                ["success"] = JsonValue.Create(false),
                ["result"] = JsonValue.Create(refusal),
            }),
            new("session.idle", 2, []),
        };
        var metrics = MetricsCollector.CollectMetrics(events, "complete output", 1000, workDir);

        var results = await AssertionEvaluator.EvaluateAssertions(
            [new Assertion(AssertionType.ExitSuccess)], metrics.AgentOutput, workDir, metrics: metrics);

        Assert.AreEqual(expectedPass, results[0].Passed, results[0].Message);
    }

    [TestMethod]
    public async Task ExitSuccessRequiresSessionIdleWhenMetricsProvided()
    {
        var metrics = new RunMetrics
        {
            AgentOutput = "partial output",
            Events = [new AgentEvent("assistant.message", 0, [])],
        };

        var results = await AssertionEvaluator.EvaluateAssertions(
            [new Assertion(AssertionType.ExitSuccess)],
            metrics.AgentOutput,
            WorkDir,
            metrics: metrics);

        Assert.IsFalse(results[0].Passed);
        Assert.Contains("did not reach session.idle", results[0].Message);
    }

    [TestMethod]
    public async Task ExitSuccessFailsClosedWhenEventsAreMissing()
    {
        var metrics = new RunMetrics
        {
            AgentOutput = "partial output",
            Events = null!,
        };

        var results = await AssertionEvaluator.EvaluateAssertions(
            [new Assertion(AssertionType.ExitSuccess)],
            metrics.AgentOutput,
            WorkDir,
            metrics: metrics);

        Assert.IsFalse(results[0].Passed);
        Assert.Contains("did not reach session.idle", results[0].Message);
    }

    [TestMethod]
    public async Task ExitSuccessPassesForCleanIdleRun()
    {
        var metrics = new RunMetrics
        {
            AgentOutput = "complete output",
            Events = [new AgentEvent("session.idle", 0, [])],
        };

        var results = await AssertionEvaluator.EvaluateAssertions(
            [new Assertion(AssertionType.ExitSuccess)],
            metrics.AgentOutput,
            WorkDir,
            metrics: metrics);

        Assert.IsTrue(results[0].Passed);
    }

    [TestMethod]
    public async Task HandlesMultipleAssertions()
    {
        var assertions = new List<Assertion>
        {
            new(AssertionType.OutputContains, Value: "hello"),
            new(AssertionType.OutputContains, Value: "world"),
            new(AssertionType.OutputContains, Value: "missing"),
        };
        var results = await AssertionEvaluator.EvaluateAssertions(assertions, "hello world", WorkDir);
        Assert.IsTrue(results[0].Passed);
        Assert.IsTrue(results[1].Passed);
        Assert.IsFalse(results[2].Passed);
    }
}

[TestClass]
public class FileContainsAssertionTests : IDisposable
{
    private readonly string _tmpDir;

    public FileContainsAssertionTests()
    {
        _tmpDir = Path.Combine(Path.GetTempPath(), $"assertions-test-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tmpDir);
        File.WriteAllText(Path.Combine(_tmpDir, "hello.cs"), "using System;\nstackalloc Span<nint> data;");
        File.WriteAllText(Path.Combine(_tmpDir, "readme.md"), "# README\nThis is a test.");
    }

    public void Dispose()
    {
        try { Directory.Delete(_tmpDir, true); } catch { }
    }

    [TestMethod]
    public async Task PassesWhenFileContainsTheValue()
    {
        var results = await AssertionEvaluator.EvaluateAssertions(
            [new Assertion(AssertionType.FileContains, Path: "*.cs", Value: "stackalloc")],
            "",
            _tmpDir);
        Assert.IsTrue(results[0].Passed);
        Assert.Contains("hello.cs", results[0].Message);
    }

    [TestMethod]
    public async Task FailsWhenFileDoesNotContainTheValue()
    {
        var results = await AssertionEvaluator.EvaluateAssertions(
            [new Assertion(AssertionType.FileContains, Path: "*.cs", Value: "notfound")],
            "",
            _tmpDir);
        Assert.IsFalse(results[0].Passed);
    }

    [TestMethod]
    public async Task FailsWhenNoFilesMatchTheGlob()
    {
        var results = await AssertionEvaluator.EvaluateAssertions(
            [new Assertion(AssertionType.FileContains, Path: "*.py", Value: "import")],
            "",
            _tmpDir);
        Assert.IsFalse(results[0].Passed);
        Assert.Contains("No file matching", results[0].Message);
    }
}

[TestClass]
public class FileNotContainsAssertionTests : IDisposable
{
    private readonly string _tmpDir;

    public FileNotContainsAssertionTests()
    {
        _tmpDir = Path.Combine(Path.GetTempPath(), $"assertions-test-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tmpDir);
        File.WriteAllText(Path.Combine(_tmpDir, "hello.cs"), "using System;\nstackalloc Span<nint> data;");
        File.WriteAllText(Path.Combine(_tmpDir, "readme.md"), "# README\nThis is a test.");
    }

    public void Dispose()
    {
        try { Directory.Delete(_tmpDir, true); } catch { }
    }

    [TestMethod]
    public async Task PassesWhenFileDoesNotContainTheValue()
    {
        var results = await AssertionEvaluator.EvaluateAssertions(
            [new Assertion(AssertionType.FileNotContains, Path: "*.cs", Value: "notfound")],
            "",
            _tmpDir);
        Assert.IsTrue(results[0].Passed);
    }

    [TestMethod]
    public async Task FailsWhenFileContainsTheValue()
    {
        var results = await AssertionEvaluator.EvaluateAssertions(
            [new Assertion(AssertionType.FileNotContains, Path: "*.cs", Value: "stackalloc")],
            "",
            _tmpDir);
        Assert.IsFalse(results[0].Passed);
        Assert.Contains("hello.cs", results[0].Message);
    }

    [TestMethod]
    public async Task FailsWhenNoFilesMatchTheGlob()
    {
        var results = await AssertionEvaluator.EvaluateAssertions(
            [new Assertion(AssertionType.FileNotContains, Path: "*.py", Value: "import")],
            "",
            _tmpDir);
        Assert.IsFalse(results[0].Passed);
        Assert.Contains("No file matching", results[0].Message);
    }
}

[TestClass]
public class EvaluateConstraintsTests
{
    private static RunMetrics MakeMetrics(
        int tokenEstimate = 1000,
        int toolCallCount = 3,
        Dictionary<string, int>? toolCallBreakdown = null,
        int turnCount = 5,
        long wallTimeMs = 10000,
        int errorCount = 0,
        bool taskCompleted = true)
    {
        return new RunMetrics
        {
            TokenEstimate = tokenEstimate,
            ToolCallCount = toolCallCount,
            ToolCallBreakdown = toolCallBreakdown ?? new Dictionary<string, int> { ["bash"] = 2, ["create_file"] = 1 },
            TurnCount = turnCount,
            WallTimeMs = wallTimeMs,
            ErrorCount = errorCount,
            TaskCompleted = taskCompleted,
            AgentOutput = "output",
            Events = [],
            WorkDir = "/tmp/test",
        };
    }

    private static EvalScenario MakeScenario(
        IReadOnlyList<string>? expectTools = null,
        IReadOnlyList<string>? rejectTools = null,
        int? maxTurns = null,
        int? maxTokens = null)
    {
        return new EvalScenario(
            Name: "test",
            Prompt: "do something",
            ExpectTools: expectTools,
            RejectTools: rejectTools,
            MaxTurns: maxTurns,
            MaxTokens: maxTokens);
    }

    [TestMethod]
    public void ReturnsEmptyWhenNoConstraintsSpecified()
    {
        var results = AssertionEvaluator.EvaluateConstraints(MakeScenario(), MakeMetrics());
        Assert.IsEmpty(results);
    }

    [TestMethod]
    public void ShellDenialRequiresTrustedRejectionEvidence()
    {
        var scenario = MakeScenario() with { DenyShell = true };
        var metrics = MakeMetrics();
        metrics.AgentOutput = "Shell was denied. PARTIAL.";
        metrics.Events.Add(new AgentEvent("assistant.message", 0, []));
        metrics.Events.Add(new AgentEvent("tool.execution_start", 0,
            new() { ["toolName"] = JsonValue.Create("bash") }));

        var result = Assert.ContainsSingle(AssertionEvaluator.EvaluateConstraints(scenario, metrics));

        Assert.AreEqual(AssertionType.ShellDenied, result.Assertion.Type);
        Assert.IsFalse(result.Passed);
        Assert.Contains("not exercised", result.Message);
    }

    [TestMethod]
    public void ShellDenialPassesWithEvaluatorRejectionEvent()
    {
        var scenario = MakeScenario() with { DenyShell = true };
        var metrics = MakeMetrics();
        metrics.Events.Add(new AgentEvent("evaluator.shell_denied", 0,
            new() { ["sessionId"] = JsonValue.Create("nested-session") }));

        var result = Assert.ContainsSingle(AssertionEvaluator.EvaluateConstraints(scenario, metrics));

        Assert.IsTrue(result.Passed);
    }

    [TestMethod]
    public void ExpectToolsPassesWhenToolWasUsed()
    {
        var results = AssertionEvaluator.EvaluateConstraints(
            MakeScenario(expectTools: ["bash"]),
            MakeMetrics());
        Assert.ContainsSingle(results);
        Assert.IsTrue(results[0].Passed);
        Assert.Contains("'bash' was used", results[0].Message);
    }

    [TestMethod]
    public void ExpectToolsFailsWhenToolWasNotUsed()
    {
        var results = AssertionEvaluator.EvaluateConstraints(
            MakeScenario(expectTools: ["python"]),
            MakeMetrics());
        Assert.IsFalse(results[0].Passed);
        Assert.Contains("'python' was not used", results[0].Message);
    }

    [TestMethod]
    public void RejectToolsPassesWhenToolWasNotUsed()
    {
        var results = AssertionEvaluator.EvaluateConstraints(
            MakeScenario(rejectTools: ["python"]),
            MakeMetrics());
        Assert.IsTrue(results[0].Passed);
    }

    [TestMethod]
    public void RejectToolsFailsWhenToolWasUsed()
    {
        var results = AssertionEvaluator.EvaluateConstraints(
            MakeScenario(rejectTools: ["create_file"]),
            MakeMetrics());
        Assert.IsFalse(results[0].Passed);
        Assert.Contains("'create_file' was used but should not be", results[0].Message);
    }

    [TestMethod]
    public void MaxTurnsPassesWhenUnderLimit()
    {
        var results = AssertionEvaluator.EvaluateConstraints(
            MakeScenario(maxTurns: 10),
            MakeMetrics(turnCount: 5));
        Assert.IsTrue(results[0].Passed);
    }

    [TestMethod]
    public void MaxTurnsFailsWhenOverLimit()
    {
        var results = AssertionEvaluator.EvaluateConstraints(
            MakeScenario(maxTurns: 3),
            MakeMetrics(turnCount: 5));
        Assert.IsFalse(results[0].Passed);
        Assert.Contains("exceeds max_turns 3", results[0].Message);
    }

    [TestMethod]
    public void MaxTokensPassesWhenUnderLimit()
    {
        var results = AssertionEvaluator.EvaluateConstraints(
            MakeScenario(maxTokens: 5000),
            MakeMetrics(tokenEstimate: 1000));
        Assert.IsTrue(results[0].Passed);
    }

    [TestMethod]
    public void MaxTokensFailsWhenOverLimit()
    {
        var results = AssertionEvaluator.EvaluateConstraints(
            MakeScenario(maxTokens: 500),
            MakeMetrics(tokenEstimate: 1000));
        Assert.IsFalse(results[0].Passed);
        Assert.Contains("exceeds max_tokens 500", results[0].Message);
    }

    [TestMethod]
    public void EvaluatesMultipleConstraintsTogether()
    {
        var results = AssertionEvaluator.EvaluateConstraints(
            MakeScenario(expectTools: ["bash"], rejectTools: ["python"], maxTurns: 10, maxTokens: 5000),
            MakeMetrics());
        Assert.AreEqual(4, results.Count);
        Assert.IsTrue(results.All(r => r.Passed));
    }

    [TestMethod]
    public void ExpectToolsChecksEachToolIndependently()
    {
        var results = AssertionEvaluator.EvaluateConstraints(
            MakeScenario(expectTools: ["bash", "python", "create_file"]),
            MakeMetrics());
        Assert.AreEqual(3, results.Count);
        Assert.IsTrue(results[0].Passed);   // bash: used
        Assert.IsFalse(results[1].Passed);  // python: not used
        Assert.IsTrue(results[2].Passed);   // create_file: used
    }
}

[TestClass]
public class RunCommandAndAssertTests : IDisposable
{
    private readonly string _tmpDir;

    public RunCommandAndAssertTests()
    {
        _tmpDir = Path.Combine(Path.GetTempPath(), $"run-cmd-test-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tmpDir);
    }

    public void Dispose()
    {
        try { Directory.Delete(_tmpDir, true); } catch { }
    }

    private static string Shell => OperatingSystem.IsWindows() ? "cmd" : "/bin/sh";

    private static string ShellArgs(string command) =>
        OperatingSystem.IsWindows()
            ? $"/c {command}"
            : $"-c \"{command}\"";

    private static Assertion CmdAssertion(
        string? commandArguments = null,
        int? expectedExitCode = null,
        string? expectedStdOutContains = null,
        string? expectedStdErrorContains = null,
        string? expectedStdOutMatches = null,
        string? expectedStdErrorMatches = null,
        int? timeout = null) =>
        new(AssertionType.RunCommandAndAssert,
            CommandArgs: new CommandAssertionArgs(
                Shell,
                commandArguments,
                expectedExitCode,
                expectedStdOutContains,
                expectedStdErrorContains,
                expectedStdOutMatches,
                expectedStdErrorMatches,
                timeout));

    [TestMethod]
    public async Task PassesWhenExitCodeMatches()
    {
        var results = await AssertionEvaluator.EvaluateAssertions(
            [CmdAssertion(commandArguments: ShellArgs("exit 0"), expectedExitCode: 0)],
            "", _tmpDir);
        Assert.IsTrue(results[0].Passed);
    }

    [TestMethod]
    public async Task FailsWhenExitCodeDoesNotMatch()
    {
        var results = await AssertionEvaluator.EvaluateAssertions(
            [CmdAssertion(commandArguments: ShellArgs("exit 1"), expectedExitCode: 0)],
            "", _tmpDir);
        Assert.IsFalse(results[0].Passed);
        Assert.Contains("exited with code 1 but expected 0", results[0].Message);
    }

    [TestMethod]
    public async Task PassesWithNonZeroExpectedExitCode()
    {
        var results = await AssertionEvaluator.EvaluateAssertions(
            [CmdAssertion(commandArguments: ShellArgs("exit 42"), expectedExitCode: 42)],
            "", _tmpDir);
        Assert.IsTrue(results[0].Passed);
    }

    [TestMethod]
    public async Task PassesWhenStdOutContainsExpectedValue()
    {
        var results = await AssertionEvaluator.EvaluateAssertions(
            [CmdAssertion(commandArguments: ShellArgs("echo hello_world"), expectedStdOutContains: "hello_world")],
            "", _tmpDir);
        Assert.IsTrue(results[0].Passed);
    }

    [TestMethod]
    public async Task FailsWhenStdOutDoesNotContainExpectedValue()
    {
        var results = await AssertionEvaluator.EvaluateAssertions(
            [CmdAssertion(commandArguments: ShellArgs("echo hello"), expectedStdOutContains: "goodbye")],
            "", _tmpDir);
        Assert.IsFalse(results[0].Passed);
        Assert.Contains("stdout did not contain expected value", results[0].Message);
    }

    [TestMethod]
    public async Task PassesWhenStdErrContainsExpectedValue()
    {
        var results = await AssertionEvaluator.EvaluateAssertions(
            [CmdAssertion(commandArguments: ShellArgs("echo error_marker 1>&2"), expectedStdErrorContains: "error_marker")],
            "", _tmpDir);
        Assert.IsTrue(results[0].Passed);
    }

    [TestMethod]
    public async Task FailsWhenStdErrDoesNotContainExpectedValue()
    {
        var results = await AssertionEvaluator.EvaluateAssertions(
            [CmdAssertion(commandArguments: ShellArgs("echo some_error 1>&2"), expectedStdErrorContains: "different_error")],
            "", _tmpDir);
        Assert.IsFalse(results[0].Passed);
        Assert.Contains("stderr did not contain expected value", results[0].Message);
    }

    [TestMethod]
    public async Task PassesWhenStdOutMatchesRegex()
    {
        var results = await AssertionEvaluator.EvaluateAssertions(
            [CmdAssertion(commandArguments: ShellArgs("echo build_v2.3.1_ok"), expectedStdOutMatches: @"build_v\d+\.\d+\.\d+_ok")],
            "", _tmpDir);
        Assert.IsTrue(results[0].Passed);
    }

    [TestMethod]
    public async Task FailsWhenStdOutDoesNotMatchRegex()
    {
        var results = await AssertionEvaluator.EvaluateAssertions(
            [CmdAssertion(commandArguments: ShellArgs("echo no_version_here"), expectedStdOutMatches: @"v\d+\.\d+\.\d+")],
            "", _tmpDir);
        Assert.IsFalse(results[0].Passed);
        Assert.Contains("stdout did not match pattern", results[0].Message);
    }

    [TestMethod]
    public async Task PassesWhenStdErrMatchesRegex()
    {
        var results = await AssertionEvaluator.EvaluateAssertions(
            [CmdAssertion(commandArguments: ShellArgs("echo warn_code_42 1>&2"), expectedStdErrorMatches: @"warn_code_\d+")],
            "", _tmpDir);
        Assert.IsTrue(results[0].Passed);
    }

    [TestMethod]
    public async Task FailsWhenStdErrDoesNotMatchRegex()
    {
        var results = await AssertionEvaluator.EvaluateAssertions(
            [CmdAssertion(commandArguments: ShellArgs("echo some_text 1>&2"), expectedStdErrorMatches: @"error_\d+")],
            "", _tmpDir);
        Assert.IsFalse(results[0].Passed);
        Assert.Contains("stderr did not match pattern", results[0].Message);
    }

    [TestMethod]
    public async Task PassesWhenAllChecksPass()
    {
        var results = await AssertionEvaluator.EvaluateAssertions(
            [CmdAssertion(
                commandArguments: ShellArgs("echo stdout_text && echo stderr_text 1>&2"),
                expectedExitCode: 0,
                expectedStdOutContains: "stdout_text",
                expectedStdErrorContains: "stderr_text")],
            "", _tmpDir);
        Assert.IsTrue(results[0].Passed);
    }

    [TestMethod]
    public async Task ExitCodeFailureShortCircuitsOtherChecks()
    {
        var results = await AssertionEvaluator.EvaluateAssertions(
            [CmdAssertion(
                commandArguments: ShellArgs("echo hello && exit 1"),
                expectedExitCode: 0,
                expectedStdOutContains: "hello")],
            "", _tmpDir);
        Assert.IsFalse(results[0].Passed);
        Assert.Contains("exited with code 1 but expected 0", results[0].Message);
    }

    [TestMethod]
    public async Task StdOutFailureShortCircuitsStdErrCheck()
    {
        var results = await AssertionEvaluator.EvaluateAssertions(
            [CmdAssertion(
                commandArguments: ShellArgs("echo wrong && echo expected_error 1>&2"),
                expectedStdOutContains: "expected_output",
                expectedStdErrorContains: "expected_error")],
            "", _tmpDir);
        Assert.IsFalse(results[0].Passed);
        Assert.Contains("stdout did not contain expected value", results[0].Message);
    }

    [TestMethod]
    public async Task IgnoresExitCodeWhenNotSpecified()
    {
        var results = await AssertionEvaluator.EvaluateAssertions(
            [CmdAssertion(
                commandArguments: ShellArgs("echo output_text && exit 1"),
                expectedStdOutContains: "output_text")],
            "", _tmpDir);
        Assert.IsTrue(results[0].Passed);
    }

    [TestMethod]
    public async Task UsesWorkDirAsProcessWorkingDirectory()
    {
        File.WriteAllText(Path.Combine(_tmpDir, "marker.txt"), "test_content");
        var catCmd = OperatingSystem.IsWindows() ? "type marker.txt" : "cat marker.txt";
        var results = await AssertionEvaluator.EvaluateAssertions(
            [CmdAssertion(commandArguments: ShellArgs(catCmd), expectedStdOutContains: "test_content")],
            "", _tmpDir);
        Assert.IsTrue(results[0].Passed);
    }

    [TestMethod]
    public async Task UsesCustomTimeoutFromAssertion()
    {
        // Use a very short timeout (1 second) so a long-running command times out.
        // Note: 'timeout' is not reliable in non-interactive contexts (exits immediately on CI),
        // so we use 'ping -n 11 127.0.0.1' which sleeps ~10s reliably everywhere.
        var sleepCmd = OperatingSystem.IsWindows() ? "ping -n 11 127.0.0.1 >nul" : "sleep 10";
        var results = await AssertionEvaluator.EvaluateAssertions(
            [CmdAssertion(commandArguments: ShellArgs(sleepCmd), expectedExitCode: 0, timeout: 1)],
            "", _tmpDir);
        Assert.IsFalse(results[0].Passed);
        Assert.Contains("Command timed out after 1s", results[0].Message);
    }

    [TestMethod]
    public async Task FallsBackToScenarioTimeout()
    {
        // Pass a short scenario timeout (1 second) - the command should time out.
        // Note: 'timeout' is not reliable in non-interactive contexts (exits immediately on CI),
        // so we use 'ping -n 11 127.0.0.1' which sleeps ~10s reliably everywhere.
        var sleepCmd = OperatingSystem.IsWindows() ? "ping -n 11 127.0.0.1 >nul" : "sleep 10";
        var results = await AssertionEvaluator.EvaluateAssertions(
            [CmdAssertion(commandArguments: ShellArgs(sleepCmd), expectedExitCode: 0)],
            "", _tmpDir, scenarioTimeoutSeconds: 1);
        Assert.IsFalse(results[0].Passed);
        Assert.Contains("Command timed out after 1s", results[0].Message);
    }
}
