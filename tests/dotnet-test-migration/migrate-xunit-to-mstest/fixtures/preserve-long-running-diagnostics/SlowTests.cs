using Xunit;

public class SlowTests
{
    [Fact]
    public async Task CompletesAfterDelay()
    {
        await Task.Delay(TimeSpan.FromSeconds(3));
    }
}
