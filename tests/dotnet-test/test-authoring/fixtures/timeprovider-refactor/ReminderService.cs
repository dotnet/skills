namespace Contoso.Reminders;

public sealed class ReminderService
{
    public bool IsDue(DateTimeOffset dueAt) => DateTimeOffset.UtcNow >= dueAt;

    public TimeSpan TimeUntilDue(DateTimeOffset dueAt)
    {
        var remaining = dueAt - DateTimeOffset.UtcNow;
        return remaining > TimeSpan.Zero ? remaining : TimeSpan.Zero;
    }
}
