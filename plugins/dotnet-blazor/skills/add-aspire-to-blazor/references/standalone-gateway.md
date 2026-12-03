# Standalone Blazor WebAssembly + Blazor Gateway

Use these steps for a standalone Blazor WebAssembly app. Replace the example paths and
resource names with the solution's values. Add only missing wiring.

## Contents
- [Shared WebAssembly client setup](wasm-client.md)
- [Replace the dev server with the gateway](#replace-the-dev-server-with-the-gateway)
- [Set the base path](#set-the-base-path)
- [The AppHost: WASM project + gateway](#the-apphost-wasm-project--gateway)
- [Validate](#validate)

Follow the [shared WebAssembly client setup](wasm-client.md) using the standalone template.
Keep its JS initializer: it fetches `_blazor/_configuration` relative to the app's base path.

## Replace the dev server with the gateway

Check the WebAssembly project for `Microsoft.AspNetCore.Components.WebAssembly.DevServer`
and `Microsoft.AspNetCore.Components.Gateway`. Remove the dev server reference if present.
Add the Gateway package if missing; match its version to the app's ASP.NET Core packages.

```xml
<ItemGroup>
  <PackageReference Include="Microsoft.AspNetCore.Components.Gateway" Version="11.0.0" PrivateAssets="all" />
</ItemGroup>
```

## Set the base path

Compare the `<base href>` in `wwwroot/index.html` with the WASM resource's AppHost sub-path.
If they match, leave it unchanged. If it is `/` or points to another path, set it to the
resource sub-path, including the trailing slash. For a resource named `app`, use:

```html
<base href="/app/" />
```

## The AppHost: WASM project + gateway

Check the AppHost for the WASM app registration, the gateway registration, and the
`WithBlazorClientApp` link. For each AppHost-managed API the WASM app calls, check its
`WithReference` call. Keep working registrations; add only missing resources or links.

Keep the existing AppHost format. Resolve project paths from its directory. Use
`AddDotnetProjectBlazorGateway` for new gateway registrations.

**Project AppHost** — add any missing package references. Keep the project's target framework:

```xml
<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net11.0</TargetFramework>
  </PropertyGroup>
  <ItemGroup>
    <PackageReference Include="Aspire.Hosting.AppHost" Version="17.0.0" />
    <PackageReference Include="Aspire.Hosting.Dotnet" Version="17.0.0" />
  </ItemGroup>
</Project>
```

From the solution root, add the Blazor hosting package:

```shell
dotnet add "<<apphost-project-path>>" package Aspire.Hosting.Blazor --prerelease
```

Confirm the resolved package matches the AppHost's Aspire version. If it does not, select a
compatible version explicitly.

**File-based AppHost** — put the package directives at the top of `apphost.cs` instead.
Replace `<<blazor-hosting-version>>` with a compatible prerelease package version:

```csharp
#:package Aspire.Hosting.AppHost@17.0.0
#:package Aspire.Hosting.Dotnet@17.0.0
#:package Aspire.Hosting.Blazor@<<blazor-hosting-version>>
```

Register the app and gateway. Omit the API registration and `WithReference` if the app
calls no AppHost-managed APIs. Before enabling the gateway process's HTTP/protobuf
exporter, check that the dashboard provides an HTTP receiver:

```csharp
using Aspire.Hosting;

var builder = DistributedApplication.CreateBuilder(args);

var apiService = builder.AddDotnetProject("your-api", "../ApiService/ApiService.csproj");

#pragma warning disable ASPIREBLAZOR001
var blazorApp = builder.AddBlazorWasmApp("app", "../Client/Client.csproj")
    .WithReference(apiService);

builder.AddDotnetProjectBlazorGateway("gateway")
    .WithExternalHttpEndpoints()
    .WithOtlpExporter(OtlpProtocol.HttpProtobuf)
    .WithBlazorClientApp(blazorApp);
#pragma warning restore ASPIREBLAZOR001

builder.Build().Run();
```

## Validate

Run the [shared validation steps](../SKILL.md#step-5--run-the-apphost-and-verify-each-signal).
After `aspire describe`, use the gateway's HTTPS port and the WASM resource name:

```shell
curl "https://localhost:<<gateway-https-port>>/<<app-resource-name>>/_blazor/_configuration"
```

- **Configuration:** Check that `OTEL_EXPORTER_OTLP_ENDPOINT` is a same-origin path
  such as `/app/_otlp`, that discovery keys exist for managed APIs only when configured,
  and that the response contains no dashboard credentials.
- **Browser:** Open the gateway URL at the resource sub-path (for example `/app/`).
  Check one existing deep link and confirm that framework assets load under that prefix.
  Look for POSTs to `/app/_otlp/v1/logs`, `/app/_otlp/v1/traces`, and `/app/_otlp/v1/metrics`.
  Use the WASM resource name as the telemetry source.
- **Managed API:** Check that the network request succeeds under `/app/_api/your-api/`
  and that the trace contains WASM client, gateway, and API spans. Verify protected
  routes reject unauthorized requests before exposing them. Skip this check if no
  managed API is configured.
