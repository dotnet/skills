using Xunit;
namespace MyApp.Tests;

[Collection("Db")]
public class OrdersTests
{
    private readonly DbFixture _fixture;
    public OrdersTests(DbFixture fixture) => _fixture = fixture;
    [Fact]
    public async Task Connects()
    {
        await _fixture.ProbeConnectionAsync();
        Assert.NotNull(_fixture.Connection);
    }
}

public class HealthTests
{
    [Fact]
    public void AcceptsSuccessStatus()
    {
        using var response = new System.Net.Http.HttpResponseMessage(System.Net.HttpStatusCode.OK);
        Assert.True(response.IsSuccessStatusCode);
    }
}
