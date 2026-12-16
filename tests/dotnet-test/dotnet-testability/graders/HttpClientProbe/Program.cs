using HttpWeather.Services;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Http;

var handler = new RecordingHandler();
var services = new ServiceCollection();
services.AddWeatherClient();
// Replace the primary handler for every registered client, however the registration was written.
services.ConfigureAll<HttpClientFactoryOptions>(options =>
    options.HttpMessageHandlerBuilderActions.Add(builder => builder.PrimaryHandler = handler));
using var provider = services.BuildServiceProvider();

var endpoint = new Uri("https://weather.invalid/forecast");
var client = provider.GetRequiredService<WeatherClient>();
Require(await client.GetForecastAsync(endpoint, CancellationToken.None) == "sunny", "The forecast body must come from the handler behind the registered client");
Require(await provider.GetRequiredService<WeatherClient>().GetForecastAsync(endpoint, CancellationToken.None) == "sunny", "Repeated requests must keep working through the factory");
Require(handler.Requests.Count == 2 && handler.Requests.All(request => request == endpoint), "Every request must flow through the registered handler");

using var cancelled = new CancellationTokenSource();
handler.BlockUntilCancelled = true;
var pending = client.GetForecastAsync(endpoint, cancelled.Token);
await handler.Entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
Require(!pending.IsCompleted, "The request must still be in flight while the handler waits");
cancelled.Cancel();
try
{
    await pending.WaitAsync(TimeSpan.FromSeconds(5));
    throw new InvalidOperationException("A cancelled request must not complete successfully");
}
catch (OperationCanceledException)
{
}
Require(handler.ObservedCancellation, "The caller's CancellationToken must reach the in-flight request");
handler.BlockUntilCancelled = false;

handler.Status = System.Net.HttpStatusCode.InternalServerError;
try
{
    await client.GetForecastAsync(endpoint, CancellationToken.None);
    throw new InvalidOperationException("A failing response must still surface as an HttpRequestException");
}
catch (HttpRequestException)
{
}

Console.WriteLine("WeatherClient factory registration, fake-handler request, cancellation, and failure behavior passed.");

static void Require(bool condition, string message)
{
    if (!condition)
        throw new InvalidOperationException(message);
}

sealed class RecordingHandler : HttpMessageHandler
{
    public List<Uri?> Requests { get; } = [];
    public System.Net.HttpStatusCode Status { get; set; } = System.Net.HttpStatusCode.OK;
    public bool BlockUntilCancelled { get; set; }
    public bool ObservedCancellation { get; private set; }
    public TaskCompletionSource Entered { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        Requests.Add(request.RequestUri);
        if (BlockUntilCancelled)
        {
            Entered.TrySetResult();
            try
            {
                await Task.Delay(Timeout.Infinite, cancellationToken);
            }
            catch (OperationCanceledException)
            {
                ObservedCancellation = true;
                throw;
            }
        }

        return new HttpResponseMessage(Status) { Content = new StringContent("sunny") };
    }
}
