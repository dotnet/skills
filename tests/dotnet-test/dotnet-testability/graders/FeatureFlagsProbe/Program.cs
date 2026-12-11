using Features;

var name = "PROBE_FLAG_" + Guid.NewGuid().ToString("N");
var other = "PROBE_OTHER_" + Guid.NewGuid().ToString("N");
Environment.SetEnvironmentVariable(other, "true");

Require(!FeatureFlags.IsEnabled(name), "An unset flag must read false from the real environment");
Require(FeatureFlags.IsEnabled(other), "Without an override the real process environment must still be read");

Environment.SetEnvironmentVariable("PROBE_NULL_" + name, "true");
Require(FeatureFlags.IsEnabled("PROBE_NULL_" + name), "The real environment value must be read before the null override");
using (FeatureFlags.Override("PROBE_NULL_" + name, null))
{
    Require(!FeatureFlags.IsEnabled("PROBE_NULL_" + name), "A null override must read as unset instead of falling back to the real environment");
}
Require(FeatureFlags.IsEnabled("PROBE_NULL_" + name), "Disposing a null override must restore the real environment value");

using (FeatureFlags.Override(name, "true"))
{
    Require(FeatureFlags.IsEnabled(name), "An active override must supply the flag value");
    Require(FeatureFlags.IsEnabled(other), "A flag without an override must fall back to the real environment");

    try
    {
        using var inner = FeatureFlags.Override(name, "false");
        Require(!FeatureFlags.IsEnabled(name), "The inner override must win while it is active");
        throw new InvalidOperationException("inner scope failure");
    }
    catch (InvalidOperationException)
    {
    }

    Require(FeatureFlags.IsEnabled(name), "Disposing the inner scope after an exception must restore the outer override, not reset to the real environment");
}
Require(!FeatureFlags.IsEnabled(name), "Disposing the outer scope must restore the production fallback");

using (FeatureFlags.Override(name, "true"))
{
    var middle = FeatureFlags.Override(name, "false");
    var innermost = FeatureFlags.Override(name, "true");
    Require(FeatureFlags.IsEnabled(name), "The innermost override must be active");
    innermost.Dispose();
    Require(!FeatureFlags.IsEnabled(name), "Disposing the innermost scope must restore the middle override");
    middle.Dispose();
    Require(FeatureFlags.IsEnabled(name), "Disposing the middle scope must restore the outer override");
}

var flows = 8;
var ready = 0;
var allOverridden = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
await Task.WhenAll(Enumerable.Range(0, flows).Select(index => Task.Run(async () =>
{
    var expected = index % 2 == 0;
    using var scope = FeatureFlags.Override(name, expected ? "true" : "false");
    if (Interlocked.Increment(ref ready) == flows)
        allOverridden.SetResult();
    await allOverridden.Task;
    await Task.Delay(10);
    Require(FeatureFlags.IsEnabled(name) == expected, $"Async flow {index} must keep its own override while other flows overlap");
    await Task.Yield();
    Require(FeatureFlags.IsEnabled(name) == expected, $"Async flow {index} must keep its own override after resuming");
})));

Require(!FeatureFlags.IsEnabled(name), "Overrides must not leak into the calling flow");
Require(Environment.GetEnvironmentVariable(name) is null, "Overrides must not write process environment variables");
Console.WriteLine("FeatureFlags nested, exception-unwound, and parallel override behavior passed.");

static void Require(bool condition, string message)
{
    if (!condition)
        throw new InvalidOperationException(message);
}
