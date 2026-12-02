---
name: migrate-dotnet10-to-dotnet11
description: >
  Migrate a .NET 10 project or solution to .NET 11 and resolve all breaking changes.
  This is a MIGRATION skill — use it when upgrading from .NET 10 to .NET 11,
  NOT for writing new programs.
  USE FOR: upgrading TargetFramework from net10.0 to net11.0, fixing build errors
  after updating the .NET 11 SDK, resolving source-breaking and behavioral changes
  in .NET 11 runtime, C# 15 compiler, and EF Core 11, adapting to updated minimum
  hardware requirements (x86-64-v2), and updating CI/CD pipelines and
  Dockerfiles for .NET 11.
  DO NOT USE FOR: .NET Framework migrations, upgrading from .NET 9 or earlier,
  greenfield .NET 11 projects, or cosmetic modernization unrelated to the upgrade.
license: MIT
---

# .NET 10 → .NET 11 Migration

Migrate a .NET 10 project or solution to .NET 11, systematically resolving all breaking changes. The outcome is a project targeting `net11.0` that builds cleanly, passes tests, and accounts for every behavioral, source-incompatible, and binary-incompatible change introduced in .NET 11.

> The bundled references are not exhaustive. Check the current [official .NET 11 breaking changes](https://learn.microsoft.com/en-us/dotnet/core/compatibility/11), including the linked ASP.NET Core and EF Core lists, for the project's technology areas.

## When to Use

- Upgrading `TargetFramework` from `net10.0` to `net11.0`
- Resolving build errors or new warnings after updating the .NET 11 SDK
- Adapting to behavioral changes in .NET 11 runtime, ASP.NET Core 11, or EF Core 11
- Updating CI/CD pipelines, Dockerfiles, or deployment scripts for .NET 11
- Fixing C# 15 compiler breaking changes after SDK upgrade

## When Not to Use

- The project already targets `net11.0` and builds cleanly — migration is done
- Upgrading from .NET 9 or earlier — address the .NET 9→10 breaking changes first
- Migrating from .NET Framework — that is a separate, larger effort
- Greenfield projects that start on .NET 11 (no migration needed)

## Inputs

| Input | Required | Description |
|-------|----------|-------------|
| Project or solution path | Yes | The `.csproj`, `.sln`, or `.slnx` entry point to migrate |
| Build command | No | How to build (e.g., `dotnet build`, a repo build script). Auto-detect if not provided |
| Test command | No | How to run tests (e.g., `dotnet test`). Auto-detect if not provided |
| Project type hints | No | Whether the project uses ASP.NET Core, EF Core, Cosmos DB, etc. Auto-detect from PackageReferences and SDK attributes if not provided |

## Workflow

> For a focused question, answer the specific question directly with actionable fixes and links to the relevant official guidance. For a migration, inspect the project and apply the workflow below. If current official guidance is unavailable, state that the bundled references may be incomplete.

### Step 1: Assess the project

1. Identify how the project is built and tested. Look for build scripts, `.sln`/`.slnx` files, or individual `.csproj` files.
2. Run `dotnet --list-sdks` to check for an installed .NET 11 SDK. An existing `global.json` may still select .NET 10; after updating it, run `dotnet --version` to confirm the selected SDK. If no suitable SDK is installed, stop and inform the user.
3. Determine which technology areas the project uses by examining:
   - **SDK attribute**: `Microsoft.NET.Sdk.Web` → ASP.NET Core; `Microsoft.NET.Sdk.WindowsDesktop` with `<UseWPF>` or `<UseWindowsForms>` → WPF/WinForms
   - **PackageReferences**: `Microsoft.EntityFrameworkCore.*` → EF Core; `Microsoft.EntityFrameworkCore.Cosmos` → Cosmos DB provider
   - **Dockerfile presence** → Container changes relevant
   - **Cryptography API usage** → DSA on macOS affected; AIA cert download changes relevant
   - **Compression API usage** → DeflateStream/GZipStream/ZipArchive changes relevant
   - **TAR API usage** → Header checksum validation and HardLink entry changes relevant
   - **`NamedPipeClientStream` usage with `SafePipeHandle`** → SYSLIB0063 constructor obsoletion relevant
   - **`BackgroundService` usage** → Host shutdown methods now report service failures
   - **`Microsoft.OpenApi` direct usage** → v3 API breaking changes in ASP.NET Core OpenAPI
   - **EF Core SQL Server with Entra ID auth** → SqlClient 7.0 auth dependency changes
   - **NativeAOT native libraries on Unix** → Output filename prefix changed
4. Record which reference documents are relevant (see the reference loading table in Step 3).
5. Do a **clean build** (`dotnet build --no-incremental` or delete `bin`/`obj`) on the current `net10.0` target to establish a clean baseline. Record any pre-existing warnings.

### Step 2: Update the Target Framework

1. In each `.csproj` (or `Directory.Build.props` if centralized), change:
   ```xml
   <TargetFramework>net10.0</TargetFramework>
   ```
   to:
   ```xml
   <TargetFramework>net11.0</TargetFramework>
   ```
   For multi-targeted projects, add `net11.0` to `<TargetFrameworks>` or replace `net10.0`.

2. Update applicable Microsoft package references to available versions compatible with .NET 11; do not assume every package uses version 11. If using Central Package Management (`Directory.Packages.props`), update versions there.

3. Run `dotnet restore`. Fix any restore errors before continuing.

4. Run `dotnet build`. Capture all errors and warnings — these will be addressed in Step 3.

### Step 3: Fix source-breaking and compilation changes

Load reference documents based on the project's technology areas:

| Reference file | When to load |
|----------------|-------------|
| `references/csharp-compiler-dotnet10to11.md` | Always (C# 15 compiler breaking changes) |
| `references/core-libraries-dotnet10to11.md` | Always (applies to all .NET 11 projects) |
| `references/sdk-msbuild-dotnet10to11.md` | Always (SDK and build tooling changes) |
| `references/aspnetcore-dotnet10to11.md` | Project uses ASP.NET Core (OpenAPI, Blazor) |
| `references/efcore-dotnet10to11.md` | Project uses Entity Framework Core |
| `references/cryptography-dotnet10to11.md` | Project uses cryptography APIs, mTLS, or targets macOS |
| `references/runtime-jit-dotnet10to11.md` | Deploying to older hardware, embedded devices, or using NativeAOT |

Work through each build error systematically. Common patterns:

1. **C# 15 Span collection expression safe-context** — Collection expressions of `Span<T>`/`ReadOnlySpan<T>` type now have `declaration-block` safe-context. Code assigning span collection expressions to variables in outer scopes will error. Use array type or move the expression to the correct scope.

2. **`ref readonly` delegates/local functions need `InAttribute`** — If synthesizing delegates from `ref readonly`-returning methods or using `ref readonly` local functions, ensure `System.Runtime.InteropServices.InAttribute` is available.

3. **`nameof(this.)` in attributes** — Remove `this.` qualifier; use `nameof(P)` instead of `nameof(this.P)`.

4. **`with()` in collection expressions (C# 15)** — `with(...)` is now treated as constructor arguments, not a method call. Use `@with(...)` to call a method named `with`.

5. **Dynamic `&&`/`||` with interface operand** — Interface types as left operand of `&&`/`||` with `dynamic` right operand now errors at compile time. Cast to concrete type or `dynamic`.

6. **EF Core Cosmos sync I/O removal** — `ToList()`, `SaveChanges()`, etc. on Cosmos provider always throw. Convert to async equivalents, return `Task` or `Task<T>`, and update callers to await them.

7. **SYSLIB0063: `NamedPipeClientStream` `isConnected` parameter obsoleted** — The constructor overload taking `bool isConnected` is obsoleted. Remove the `isConnected` argument and use the new 3-parameter constructor. Projects with `TreatWarningsAsErrors` will fail to build.

8. **`when` switch-expression-arm parsing** — `(X.Y) when` is now parsed as a constant pattern with a `when` clause instead of a cast expression, which can cause existing code to fail to compile or change meaning. Review switch expressions using `when` and adjust syntax as needed.

9. **Microsoft.OpenApi v3 breaking changes** — `Microsoft.AspNetCore.OpenApi` now depends on `Microsoft.OpenApi` 3.x. Code using changed object-model APIs may need updates. Follow the v3 upgrade guide.

10. **EF Core Design package no longer transitive** — `Microsoft.EntityFrameworkCore.Tools` and `.Tasks` no longer depend on `.Design`. Add an explicit `PackageReference` if needed.

11. **EFOptimizeContext MSBuild property removed** — Replace with `<EFScaffoldModelStage>` and `<EFPrecompileQueriesStage>`.

### Step 4: Address behavioral changes

These changes compile successfully but alter runtime behavior. Review each one and determine impact:

1. **DeflateStream/GZipStream empty payload** — Now writes headers and footers even for empty payloads. If your code checks for zero-length output, update the check.

2. **Cosmos unmapped properties** — EF Core 11 no longer preserves unmapped JSON properties when saving a document. Map all properties that must survive or use `CosmosClient` directly; test with existing documents before deployment.

3. **TAR header checksum validation** — TAR-reading APIs now verify checksums. Corrupted or hand-crafted TAR files may now fail to read.

4. **ZipArchive.CreateAsync eager loading** — `ZipArchive.CreateAsync` reads the central directory eagerly. Malformed entry errors can occur during creation instead of `Entries` access; account for upfront work for large archives.

5. **Environment.TickCount consistency** — Made consistent with Windows timeout behavior. Code relying on specific tick count behavior may need adjustment.

6. **DSA removed from macOS** — DSA cryptographic operations throw on macOS. Use a different algorithm (RSA, ECDSA).

7. **Japanese Calendar minimum date** — Minimum supported date corrected. Code using very early Japanese Calendar dates may be affected.

8. **Minimum hardware requirements** — x86/x64 baseline moved to `x86-64-v2`. Arm64 minimums did not change; some ReadyToRun targets changed and may fall back to JIT on older supported hardware.

9. **Mono launch target for .NET Framework** — No longer set automatically. If using Mono for .NET Framework apps on Linux, specify explicitly.

10. **BackgroundService failure reporting** — With the default `StopHost` behavior, an unhandled `ExecuteAsync()` exception already stopped the host in .NET 10. In .NET 11, `RunAsync`, `StopAsync`, and `WaitForShutdownAsync` also throw, usually resulting in a nonzero exit code. Check exit-code handling; retain failure reporting unless success on failure is explicitly required.

11. **ZipArchive CRC32 validation** — Entry reads validate CRC32 checksums and throw `InvalidDataException` for a mismatch. Handle invalid archives; do not assume partially read entries have been validated.

12. **TarWriter emits HardLink entries** — Hard-linked files are now written as `HardLink` entries instead of duplicated data. Consumers of .NET-produced tar archives must handle `HardLink` entries.

13. **AIA certificate downloads disabled** — Server-side `SslStream` client-certificate validation without a custom chain policy no longer downloads intermediate CAs via AIA by default. Supply intermediates on the server or have clients send them.

14. **Blazor Virtualize OverscanCount default changed** — Default `OverscanCount` changed from 3 to 15. Set explicitly if performance-sensitive.

15. **Microsoft.Data.SqlClient 7.0 — Entra ID auth separated** — Azure/Entra ID authentication dependencies removed from the core SqlClient package. Add `Microsoft.Data.SqlClient.Extensions.Azure` if using Entra ID auth.

16. **SqlVector&lt;T&gt; excluded from SELECT** — Vector properties are no longer auto-loaded. Use explicit projections to include vector values.

17. **SQLitePCLRaw bundles** — Several older bundles, including `bundle_e_sqlcipher`, are unmaintained and incompatible with SQLitePCLRaw.Core 3.x. Select a supported provider and verify existing encrypted databases remain readable.

18. **NativeAOT Unix native library `lib` prefix** — Output filenames now include `lib` prefix on Linux/macOS (e.g., `libMyLib.so`).

### Step 5: Update infrastructure

1. **Dockerfiles**: Update base images from 10.0 to 11.0:
   ```dockerfile
   # Before
   FROM mcr.microsoft.com/dotnet/sdk:10.0 AS build
   FROM mcr.microsoft.com/dotnet/aspnet:10.0
   # After
   FROM mcr.microsoft.com/dotnet/sdk:11.0 AS build
   FROM mcr.microsoft.com/dotnet/aspnet:11.0
   ```

2. **CI/CD pipelines**: Update SDK version references. For `global.json`, check the [current .NET 11 SDK release](https://dotnet.microsoft.com/en-us/download/dotnet/11.0) and set `sdk.version` to a full installed version, not `11.0.x` or an incomplete prerelease version. Preserve other keys and the existing roll-forward policy; make the selected version available in CI.

3. **Hardware deployment targets**: Verify x86/x64 targets meet the x86-64-v2 minimum; check ReadyToRun startup performance on older supported Arm64 devices.

### Step 6: Verify

1. Run a full clean build: `dotnet build --no-incremental`
2. Run all tests: `dotnet test`
3. If the application is containerized, build and test the container image
4. Smoke-test the application, paying special attention to:
   - Compression behavior with empty streams
   - TAR file reading (checksum validation and HardLink entries)
   - EF Core Cosmos DB operations (must be async)
   - DSA usage on macOS
   - Preservation of unmapped Cosmos document properties
   - Span collection expression assignments
   - BackgroundService exception handling
   - mTLS / client certificate chain validation
   - EF Core SQL Server with Entra ID authentication
   - NativeAOT output filenames on Unix
5. Review the diff and ensure no unintended behavioral changes were introduced

## Reference Documents

The `references/` folder contains detailed breaking change information organized by technology area. Load only the references relevant to the project being migrated:

| Reference file | When to load |
|----------------|-------------|
| `references/csharp-compiler-dotnet10to11.md` | Always (C# 15 compiler breaking changes) |
| `references/core-libraries-dotnet10to11.md` | Always (applies to all .NET 11 projects) |
| `references/sdk-msbuild-dotnet10to11.md` | Always (SDK and build tooling changes) |
| `references/aspnetcore-dotnet10to11.md` | Project uses ASP.NET Core (OpenAPI, Blazor) |
| `references/efcore-dotnet10to11.md` | Project uses Entity Framework Core |
| `references/cryptography-dotnet10to11.md` | Project uses cryptography APIs, mTLS, or targets macOS |
| `references/runtime-jit-dotnet10to11.md` | Deploying to older hardware, embedded devices, or using NativeAOT |
