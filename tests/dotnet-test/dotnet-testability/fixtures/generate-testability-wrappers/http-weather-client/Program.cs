using Microsoft.Extensions.DependencyInjection;

var services = new ServiceCollection();
using var provider = services.BuildServiceProvider();
Console.WriteLine("HttpWeather");
