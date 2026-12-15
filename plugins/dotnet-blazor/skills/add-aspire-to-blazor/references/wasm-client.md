# Configure the WebAssembly client

Use this reference for standalone WebAssembly and for the WebAssembly client of a
Blazor Web App. Skip it for server-only apps.

## Add client service defaults

Check the client project's references and other solution projects for a compatible library
that provides `AddBlazorClientServiceDefaults()`. If you find one, reuse it and add the
project reference only if missing. Check the client's `Program.cs` and add only the
missing startup calls in the order shown below.

If no compatible library exists, run `dotnet new blazorwasm-servicedefaults --help` to check the template.
From the solution root, replace the path placeholders and run **one** template command:

```shell
# Standalone: include the JS initializer that fetches configuration from the gateway.
dotnet new blazorwasm-servicedefaults -o "<<client-defaults-directory>>"

# Hosted: omit that initializer; the server supplies configuration with WithBrowserOptions.
dotnet new blazorwasm-servicedefaults --hosted -o "<<client-defaults-directory>>"
```

If the client does not yet reference the library, run this from the solution root:

```shell
dotnet add "<<client-project-path>>" reference "<<client-defaults-project-path>>"
```

In the client's `Program.cs`, add any missing calls before building the WebAssembly host:

```csharp
using Microsoft.Extensions.Hosting;

// After creating the WebAssemblyHostBuilder:
builder.Configuration.AddEnvironmentVariables();
builder.AddBlazorClientServiceDefaults();
```

Keep the generated telemetry and discovery setup. Let the WebAssembly host start its
registered hosted services; do not resolve telemetry providers manually.

## Register clients for AppHost-managed APIs

Skip this section if there are no AppHost-managed APIs. Keep existing registrations and
access policies for third-party APIs. For each managed API, check the named or typed client
registration. If it uses the correct resource name and transport policy, leave it unchanged.
If it uses a literal backend address, update that registration rather than adding a second one.

For a new named client, put the registration in `ApiClientExtensions.cs` in the WebAssembly
project. Use the actual project namespace and AppHost resource name:

```csharp
using System;
using Microsoft.Extensions.DependencyInjection;

namespace Client;

public static class ApiClientExtensions
{
    public static void AddAppApiClients(this IServiceCollection services)
    {
        services.AddHttpClient("your-api", client =>
        {
            client.BaseAddress = new Uri("https+http://your-api");
        });
    }
}
```

Use the `https` scheme instead if the API requires HTTPS-only discovery. Import the helper's
namespace and call `builder.Services.AddAppApiClients()` in the client's `Program.cs`.
If the same component calls the API on the server, call the same helper from the hosted
server's `Program.cs` using its existing reference to the WebAssembly project. Do not have
the server call `AddBlazorClientServiceDefaults()`; it uses server service defaults.

Inject `IHttpClientFactory` and call `CreateClient("your-api")` in either runtime.
The AppHost and the browser host supply the address: the server resolves the API resource
directly, while the browser resolves the same resource name to a same-origin proxy route.
