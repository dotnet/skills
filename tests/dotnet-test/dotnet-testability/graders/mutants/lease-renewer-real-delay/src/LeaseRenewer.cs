namespace Leasing;

public sealed class LeaseRenewer
{
    private readonly TimeProvider _clock;

    public LeaseRenewer() : this(TimeProvider.System)
    {
    }

    public LeaseRenewer(TimeProvider clock)
    {
        _clock = clock;
    }

    public async Task<DateTimeOffset> RenewAfterAsync(
        TimeSpan delay,
        CancellationToken cancellationToken = default)
    {
        await Task.Delay(delay, cancellationToken);
        return _clock.GetUtcNow();
    }
}
