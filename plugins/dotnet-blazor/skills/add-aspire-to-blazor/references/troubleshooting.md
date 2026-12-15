# Troubleshoot Blazor Aspire integration

| Symptom | Check and act |
|---|---|
| Standalone page is blank or assets return 404 | Compare `wwwroot/index.html`'s `<base href>` with the WASM resource sub-path. If they differ, set the base to the resource sub-path, including its trailing slash. |
| AppHost cannot resolve a `Projects.*` type | For new registrations, use the path-based `AddDotnetProject` or `AddBlazorWasmApp` API. Keep working legacy registrations. |
| Gateway fails to acquire its CLI | Check that the configured NuGet sources provide the `Microsoft.AspNetCore.Components.Gateway.Cli` version requested by Aspire. |
| Managed API request goes cross-origin | Check that the client uses the API resource name, not the backend host and port. Verify that the gateway or hosted proxy resolves the discovery entry to the browser's origin. If using a hostname alias, compare it with the AppHost-advertised HTTPS origin. |
| Browser metrics are missing but logs and traces appear | Keep the same page open through one export interval. Check whether a metrics POST was accepted, then select the browser source in the dashboard's **Metrics** view. |
| Hosting telemetry grows while the app is idle | Confirm the OTLP proxy produces a feedback loop in traces. Exclude only the confirmed telemetry ingress and dashboard destination from instrumentation. Compose existing filters; do not drop all `/v1/` requests or weaken HTTPS. |

## Missing browser OTLP endpoint

Check `WithBlazorClientApp` on the standalone path or `ProxyBlazorTelemetry()` on the
hosted path. Check whether the proxy can resolve `otlp-http` on the dashboard resource.
Do not use the dashboard's gRPC endpoint for browser export or add `WithOtlpExporter`
to create the receiver; it configures the gateway process's own exporter.

If the HTTP receiver is missing, add `ASPIRE_DASHBOARD_OTLP_HTTP_ENDPOINT_URL` to
`environmentVariables` in the active profile in `Properties/launchSettings.json`
for a project-based AppHost or `apphost.run.json` for a single-file AppHost.
Keep the existing gRPC setting. Use the same scheme and a distinct port. The AppHost
also recognizes `DOTNET_DASHBOARD_OTLP_HTTP_ENDPOINT_URL` as a fallback. For an
external dashboard, use its configured HTTP/protobuf endpoint.

Restart the AppHost and verify the browser receives a same-origin OTLP path and
can export through it. Keep dashboard addresses, credentials, and login tokens
out of browser configuration and reports.
