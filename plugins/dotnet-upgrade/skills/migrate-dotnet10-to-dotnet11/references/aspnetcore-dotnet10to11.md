# ASP.NET Core Breaking Changes (.NET 11)

These breaking changes affect ASP.NET Core projects. Source: https://learn.microsoft.com/en-us/dotnet/core/compatibility/11

> This reference is selective; check the current official list for other changes.

## Source-Incompatible Changes

### Microsoft.OpenApi updated to v3 with OpenAPI 3.2.0 support

**Impact: Medium.** `Microsoft.AspNetCore.OpenApi` updated its dependency from `Microsoft.OpenApi` 2.x to 3.x, adding OpenAPI 3.2.0 document generation. The underlying `Microsoft.OpenApi` library has breaking API changes in the v2→v3 transition.

Code that uses changed `Microsoft.OpenApi` object-model APIs may need updates. Transformer parameters remain concrete types, but nested types can now be interfaces; replace removed `OpenApiAny` values with `JsonNode` values as needed.

**Fix:** Follow the [Microsoft.OpenApi v3 upgrade guide](https://github.com/microsoft/OpenAPI.NET/blob/main/docs/upgrade-guide-3.md). Also check consumers of generated documents: the default output changes from OpenAPI 3.1 to 3.2; set `OpenApiOptions.OpenApiVersion` to `OpenApi3_1` if required.

Sources: https://learn.microsoft.com/en-us/aspnet/core/breaking-changes/11/microsoft-openapi-3x and https://learn.microsoft.com/en-us/aspnet/core/breaking-changes/11/openapi-version-default-3-2

## Behavioral Changes

### Blazor Virtualize&lt;T&gt; default OverscanCount changed from 3 to 15 (Preview 3)

**Impact: Low.** The default `OverscanCount` on the `Virtualize<TItem>` component changed from `3` to `15` to support variable-height item measurement. `QuickGrid` retains its own default of `3`.

**Fix:** If performance-sensitive, set `OverscanCount` explicitly: `<Virtualize OverscanCount="3" />`.

Source: https://github.com/dotnet/aspnetcore/pull/64964
