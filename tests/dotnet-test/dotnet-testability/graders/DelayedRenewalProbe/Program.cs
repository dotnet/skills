using System.Reflection;
using Leasing;
using Microsoft.Extensions.Time.Testing;

var start = new DateTimeOffset(2041, 3, 4, 5, 6, 7, TimeSpan.Zero);
var delay = TimeSpan.FromMinutes(5);
var clock = new FakeTimeProvider(start);
var renewer = CreateWith(clock);

var renewal = renewer.RenewAfterAsync(delay);
Require(!renewal.IsCompleted, "Renewal must be pending before any fake time passes");

clock.Advance(delay - TimeSpan.FromMilliseconds(1));
await Task.Delay(200);
Require(!renewal.IsCompleted, "Renewal must still be pending one millisecond before the fake deadline");

clock.Advance(TimeSpan.FromMilliseconds(1));
var renewedAt = await renewal.WaitAsync(TimeSpan.FromSeconds(5));
Require(renewedAt == start + delay, "Renewal must complete exactly at the fake deadline and record the fake clock's UTC time");

using var cancellation = new CancellationTokenSource();
var cancellable = renewer.RenewAfterAsync(TimeSpan.FromHours(1), cancellation.Token);
await Task.Delay(100);
Require(!cancellable.IsCompleted, "A pending renewal must not complete without fake time or cancellation");
cancellation.Cancel();
try
{
    await cancellable.WaitAsync(TimeSpan.FromSeconds(5));
    throw new InvalidOperationException("A cancelled renewal must not complete successfully");
}
catch (OperationCanceledException)
{
}
Require(cancellable.IsCanceled, "A renewal cancelled while pending must end canceled");

var original = OriginalCaller.Create();
var before = DateTimeOffset.UtcNow;
var recorded = await original.RenewAfterAsync(TimeSpan.Zero).WaitAsync(TimeSpan.FromSeconds(5));
Require(recorded >= before - TimeSpan.FromSeconds(5) && recorded <= DateTimeOffset.UtcNow + TimeSpan.FromSeconds(5),
    "The original `new LeaseRenewer()` caller path must keep using the system clock");

Console.WriteLine("LeaseRenewer fake-time deadline and cancellation behavior passed.");

// The prompt asks only for an outcome, so accept any public or internal constructor that takes a TimeProvider
// and leaves every other parameter optional.
static LeaseRenewer CreateWith(TimeProvider clock)
{
    var constructor = typeof(LeaseRenewer).GetConstructors(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance)
        .Where(candidate => !candidate.IsPrivate && !candidate.IsFamily)
        .Where(candidate => candidate.GetParameters().Any(parameter => parameter.ParameterType == typeof(TimeProvider))
            && candidate.GetParameters().All(parameter => parameter.ParameterType == typeof(TimeProvider) || parameter.HasDefaultValue))
        .OrderBy(candidate => candidate.GetParameters().Length)
        .FirstOrDefault()
        ?? throw new InvalidOperationException("LeaseRenewer must accept a TimeProvider through a public or internal constructor (other parameters must be optional)");
    var arguments = constructor.GetParameters()
        .Select(parameter => parameter.ParameterType == typeof(TimeProvider) ? clock : parameter.DefaultValue)
        .ToArray();
    return (LeaseRenewer)constructor.Invoke(arguments);
}

static void Require(bool condition, string message)
{
    if (!condition)
        throw new InvalidOperationException(message);
}
