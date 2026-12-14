using Xunit;
namespace MyApp.Tests;

[Collection("Db")]
public class CustomersTests
{
    private readonly DbFixture _fixture;
    public CustomersTests(DbFixture fixture) => _fixture = fixture;
    [Fact]
    public async Task Connects()
    {
        await _fixture.ProbeConnectionAsync();
        Assert.NotNull(_fixture.Connection);
    }
}
