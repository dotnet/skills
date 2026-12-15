# Hosted Blazor Web App + Aspire (server-hosted YARP + browser telemetry)

For a **Blazor Web App** (`Microsoft.NET.Sdk.Web` server calling `AddRazorComponents()`, any interactivity: Server, WebAssembly, or Auto). The web app joins the AppHost as a **server project**. On this path the **server** reaches the API and pushes configuration to the browser: it hosts a **YARP reverse proxy** (bound from config the AppHost emits) so the interactive-WASM client reaches the API and the OTLP dashboard **same-origin**, and it pushes service-discovery + OTLP config to the client with `WithBrowserOptions` (delivered via the Blazor-Configuration DOM comment — no `/_blazor/_configuration` endpoint and no gateway).

Work through the capabilities below and add only what the solution is missing. The moving parts that make browser telemetry work here are the AppHost's `ProxyBlazorService`/`ProxyBlazorTelemetry` calls, the server's YARP proxy bound from the host-emitted config, and the server's `WithBrowserOptions` push.

For static SSR or Interactive Server without WebAssembly execution, skip the client defaults,
YARP browser proxy, browser configuration push, and browser telemetry sections. Register the server
with the AppHost and add server/API service defaults and discovery only. Do not add a `.Client`
project or change render modes. For mixed-mode apps, preserve the existing render-mode registrations
and apply browser pieces only to the WebAssembly path; the code below illustrates both modes.
Keep existing middleware, authentication/authorization, antiforgery, and endpoint behavior when
merging the examples; do not replace the entire startup file.
Decide how each proxied API is authorized before exposing it. YARP routes do not inherit
authorization from Blazor pages. If the front end enforces access control, configure the
appropriate YARP `AuthorizationPolicy` on the generated API route and verify that an
unauthenticated request is rejected. Same-origin routing does not enforce authorization.

Project and resource names here (`WebApp`/`WebApp.Client`, `ClientServiceDefaults`, `your-api`, `webapp`) are illustrative — map them to the solution's actual names and paths.

## Contents
- [Shared WebAssembly client setup](wasm-client.md)
- [Server: YARP proxy + browser config push](#server-yarp-proxy--browser-config-push)
- [The AppHost: proxy the API and its telemetry](#the-apphost-proxy-the-api-and-its-telemetry)
- [Validate](#validate)

Follow the [shared WebAssembly client setup](wasm-client.md) using the `--hosted` template.
Do not add the standalone configuration initializer: the server supplies those values
through `WithBrowserOptions`.

## Server: YARP proxy + browser config push

Check the server for YARP registration against `ReverseProxy` configuration,
`AddServiceDiscoveryDestinationResolver()`, `MapReverseProxy()`, and
`WithBrowserOptions()` on the Razor component endpoint chain. Follow any existing
helper calls to check their implementation. Keep working setup and add only the missing
package references or helper calls shown below.

**Server `.csproj`** — reference `ServiceDefaults`, add the YARP packages, and keep the template's `Components.WebAssembly.Server` reference:

```xml
<ItemGroup>
  <ProjectReference Include="..\WebApp.Client\WebApp.Client.csproj" />
  <PackageReference Include="Microsoft.AspNetCore.Components.WebAssembly.Server" Version="11.0.0" />
  <!-- YARP bound from the host-emitted ReverseProxy config, with service discovery resolution. -->
  <PackageReference Include="Yarp.ReverseProxy" Version="2.3.0" />
  <PackageReference Include="Microsoft.Extensions.ServiceDiscovery.Yarp" Version="11.0.1" />
</ItemGroup>
<ItemGroup>
  <ProjectReference Include="..\..\ServiceDefaults\ServiceDefaults.csproj" />
</ItemGroup>
```

**Server `Program.cs`** — add missing service defaults and call the helpers below. Keep the
existing middleware and render-mode registrations. Place `AddAspireBlazorProxy()` before
`Build()`, `MapAspireBlazorProxy()` after `Build()`, and `WithAspireBrowserConfiguration()`
at the end of the existing Razor component endpoint chain:

```csharp
using WebApp;
using WebApp.Components;

var builder = WebApplication.CreateBuilder(args);

// Aspire service defaults: OpenTelemetry, health checks, service discovery, resilience.
builder.AddServiceDefaults();

builder.Services.AddRazorComponents()
    .AddInteractiveServerComponents()
    .AddInteractiveWebAssemblyComponents();

builder.AddAspireBlazorProxy();

var app = builder.Build();

app.MapDefaultEndpoints();       // /health and /alive

// Keep existing error handling, HTTPS, and antiforgery middleware here.
app.MapStaticAssets();

app.MapAspireBlazorProxy();

app.MapRazorComponents<App>()
    .AddInteractiveServerRenderMode()
    .AddInteractiveWebAssemblyRenderMode()
    .AddAdditionalAssemblies(typeof(WebApp.Client._Imports).Assembly)
    .WithAspireBrowserConfiguration(app.Configuration);

app.Run();
```

**Server `AspireBlazorExtensions.cs`** — add this file next to the server's `Program.cs`.
Replace `WebApp` with the server project's namespace. Keep proxy setup and configuration
parsing in this file, not in `Program.cs`.

```csharp
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace WebApp;

internal static class AspireBlazorExtensions
{
    public static void AddAspireBlazorProxy(this WebApplicationBuilder builder)
    {
        var reverseProxy = builder.Configuration.GetSection("ReverseProxy");
        if (reverseProxy.Exists())
        {
            builder.Services.AddReverseProxy()
                .LoadFromConfig(reverseProxy)
                .AddServiceDiscoveryDestinationResolver();
        }
    }

    public static void MapAspireBlazorProxy(this WebApplication app)
    {
        if (app.Configuration.GetSection("ReverseProxy").Exists())
        {
            app.MapReverseProxy();
        }
    }

    public static RazorComponentsEndpointConventionBuilder WithAspireBrowserConfiguration(
        this RazorComponentsEndpointConventionBuilder endpoints, IConfiguration configuration)
    {
        var environment = ParseBrowserEnvironment(configuration["Client:ConfigResponse"]);
        return endpoints.WithBrowserOptions(options =>
        {
            foreach (var (key, value) in environment)
            {
                options.InteractiveWebAssembly.EnvironmentVariables[key] = value;
            }
        });
    }

    private static IReadOnlyDictionary<string, string> ParseBrowserEnvironment(string? configResponse)
    {
        var result = new Dictionary<string, string>(StringComparer.Ordinal);
        if (string.IsNullOrEmpty(configResponse))
        {
            return result;
        }

        using var document = JsonDocument.Parse(configResponse);
        if (document.RootElement.TryGetProperty("webAssembly", out var webAssembly) &&
            webAssembly.TryGetProperty("environment", out var environment))
        {
            const string originToken = "__ORIGIN__";
            foreach (var item in environment.EnumerateObject())
            {
                if (item.NameEquals("OTEL_EXPORTER_OTLP_HEADERS"))
                {
                    continue;
                }

                var value = item.Value.GetString()
                    ?? throw new InvalidOperationException($"Browser setting '{item.Name}' must be a string.");
                result[item.Name] = value.StartsWith(originToken + "/", StringComparison.Ordinal)
                    ? value[originToken.Length..]
                    : value;
            }
        }

        return result;
    }
}
```

`WithBrowserOptions` (namespace `Microsoft.AspNetCore.Builder`) takes an `Action<BrowserOptions>`.
The .NET 11 RTM member is `InteractiveWebAssembly.EnvironmentVariables`; only the incoming
Aspire JSON still uses `webAssembly.environment`. Don't add the obsolete
`UseWebAssemblyDebugging()` middleware or `inspectUri` settings from older templates.

Do not pass dashboard headers or secrets to the client.

## The AppHost: proxy the API and its telemetry

Check the AppHost for the server project registration and `ProxyBlazorTelemetry()`.
For each AppHost-managed API the app calls, check `WithReference(api)` for server calls
and `ProxyBlazorService(api)` for browser calls. Add only the missing registrations or
calls; skip API wiring when there is no managed API.

Use the existing project or file-based AppHost with the
[Aspire 17 package references or directives](standalone-gateway.md#the-apphost-wasm-project--gateway).
Register the **server** project, not its `.Client` project. Resolve paths from the AppHost
directory, and suppress `ASPIREBLAZOR001` only around the experimental proxy calls:

```csharp
using Aspire.Hosting;

var builder = DistributedApplication.CreateBuilder(args);

var apiService = builder.AddDotnetProject("your-api", "../ApiService/ApiService.csproj");

var webApp = builder.AddDotnetProject("webapp", "../WebApp/WebApp/WebApp.csproj")
    .WithExternalHttpEndpoints()
    .WithReference(apiService);         // server-side service discovery (prerender)

#pragma warning disable ASPIREBLAZOR001
webApp.ProxyBlazorService(apiService)
    .ProxyBlazorTelemetry();
#pragma warning restore ASPIREBLAZOR001

builder.Build().Run();
```

`ProxyBlazorService` and `ProxyBlazorTelemetry` emit `ReverseProxy` config and a
`Client:ConfigResponse` JSON payload. Aspire resolves a browser-facing API route in local runs;
open the AppHost-advertised HTTPS URL for same-origin requests. If you use an alias or
forwarded URL, verify the resolved API origin matches the browser origin before claiming
the route is same-origin.

Add a health probe and startup wait only if the selected API profile serves the readiness
endpoint. The default `/health` endpoint from ServiceDefaults is development-only.

The browser's OTLP endpoint is relative (`/_otlp`). Deliver only the browser configuration via
`WithBrowserOptions`; YARP forwards requests to their destinations. If there is no API, omit its
registration, `WithReference`, and `ProxyBlazorService`, but keep
`webApp.ProxyBlazorTelemetry()` when browser telemetry is wanted.

## Validate

Run the [shared validation steps](../SKILL.md#step-5--run-the-apphost-and-verify-each-signal).
Open the AppHost-advertised HTTPS URL without adding a gateway sub-path.

- **Server API discovery:** If configured, open a server-rendered page that calls the
  API. Confirm the data renders and the trace contains server and API spans.
- **Browser:** Open a route that actually runs WebAssembly. Trigger an interaction,
  then look for POSTs to `/_otlp/v1/logs`, `/_otlp/v1/traces`, and `/_otlp/v1/metrics`.
  Use `webapp (client)` as the telemetry source for a server resource named `webapp`.
- **Browser API discovery:** If configured, confirm a successful same-origin request
  under `/_api/your-api/` and a trace containing browser, server, and API spans.
