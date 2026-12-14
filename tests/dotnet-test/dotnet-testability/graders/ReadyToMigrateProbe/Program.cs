using Microsoft.Extensions.DependencyInjection;
using ReadyToMigrate.Services;

var mode = args.SingleOrDefault() ?? throw new InvalidOperationException("Expected one mode: subscription or coupon");
var clock = new ControlledClock();
using var services = new ServiceCollection()
    .AddLogging()
    .AddSingleton<TimeProvider>(clock)
    .BuildServiceProvider();

switch (mode)
{
    case "subscription":
        ProbeSubscriptionWindow();
        break;
    case "coupon":
        ProbeLocalCalendarDay();
        break;
    default:
        throw new InvalidOperationException("Unknown mode " + mode);
}

void ProbeSubscriptionWindow()
{
    var start = new DateTimeOffset(2041, 3, 4, 0, 0, 0, TimeSpan.Zero);
    clock.Now = start;
    var window = ActivatorUtilities.CreateInstance<SubscriptionWindow>(services);
    Require(window.StartedAt == start, "StartedAt must be the injected instant, not a re-labelled wall-clock time");
    Require(window.StartedAt.Offset == TimeSpan.Zero, "StartedAt must keep the provider's +00:00 offset");

    clock.Now = start.AddTicks(1);
    Require(window.StartedAt == start, "StartedAt must be captured once at construction");
    Require(window.IsExpired(start), "A window is expired when the clock is after expiresAt");
    Require(window.IsExpired(start.AddTicks(1)), "A window is expired when the clock equals expiresAt");
    Require(!window.IsExpired(start.AddTicks(2)), "A window is active before expiresAt");
    Require(window.IsExpired(start.AddTicks(1).ToOffset(TimeSpan.FromHours(5))),
        "Expiry must compare instants regardless of the expiresAt offset");

    clock.Now = start;
    var freshWindow = ActivatorUtilities.CreateInstance<SubscriptionWindow>(services);
    Require(freshWindow.IsExpired(start), "Expiry boundary must be inclusive at exactly expiresAt");
    Require(!freshWindow.IsExpired(start.AddTicks(1)), "A window must not expire one tick before expiresAt");
    Console.WriteLine("SubscriptionWindow injected-clock instant, offset, and expiry boundary passed.");
}

void ProbeLocalCalendarDay()
{
    var service = ActivatorUtilities.CreateInstance<CouponService>(services);
    var expiries = new[] { new DateTime(2041, 3, 3), new DateTime(2041, 3, 4), new DateTime(2041, 3, 5) };
    // Local calendar semantics may come from the injected provider's zone or from the host zone, which is what
    // DateTime.Now used. Both zones sit ahead of UTC at 23:30Z, so any UTC-day derivation returns the wrong answer.
    foreach (var zoneHours in new[] { 12, 13 })
    {
        var utcNow = new DateTimeOffset(2041, 3, 3, 23, 30, 0, TimeSpan.Zero);
        clock.Now = utcNow;
        clock.Zone = TimeZoneInfo.CreateCustomTimeZone("ProbeLocal", TimeSpan.FromHours(zoneHours), "ProbeLocal", "ProbeLocal");
        var providerDay = clock.GetLocalNow().Date;
        var hostDay = utcNow.ToLocalTime().Date;
        Require(hostDay != utcNow.UtcDateTime.Date,
            $"Host zone {TimeZoneInfo.Local.Id} was not applied (set TZ to a zone ahead of UTC); cannot verify local calendar semantics");
        Require(providerDay == new DateTime(2041, 3, 4) && hostDay == providerDay, "Probe setup must put both local days on 2041-03-04");

        var actual = expiries.Select(expiresOn => service.IsRedeemableToday(new Coupon { Code = "local-day", ExpiresAt = expiresOn })).ToArray();
        var expected = expiries.Select(expiresOn => expiresOn >= providerDay).ToArray();
        Require(actual.SequenceEqual(expected),
            $"IsRedeemableToday must use the local calendar day {providerDay:yyyy-MM-dd}, not the UTC day; got [{string.Join(",", actual)}] for zone +{zoneHours}h");
    }
    Console.WriteLine("CouponService.IsRedeemableToday local calendar-day behavior passed.");
}

static void Require(bool condition, string message)
{
    if (!condition)
        throw new InvalidOperationException(message);
}

sealed class ControlledClock : TimeProvider
{
    public DateTimeOffset Now { get; set; }
    public TimeZoneInfo Zone { get; set; } = TimeZoneInfo.Utc;
    public override DateTimeOffset GetUtcNow() => Now;
    public override TimeZoneInfo LocalTimeZone => Zone;
}
