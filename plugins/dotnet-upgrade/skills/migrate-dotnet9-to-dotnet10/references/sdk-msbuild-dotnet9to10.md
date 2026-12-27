# SDK and MSBuild Breaking Changes (.NET 10)

These changes affect the .NET SDK, CLI tooling, NuGet, and MSBuild behavior.

## Source-Incompatible Changes

### NU1510 raised for direct references pruned by NuGet

If NuGet prunes a direct `PackageReference` because the package is already part of the shared framework, a `NU1510` warning is raised. Remove the explicit reference if it's provided by the framework.

### PackageReference without a version raises an error

Every `<PackageReference>` must now have a `Version` attribute or use Central Package Management. Missing versions raise an error instead of resolving to the latest.

### Other source-incompatible changes

- `dnx.ps1` file removed from .NET SDK — remove any references
- File-level directives (`#r`, `#load`) no longer accept double-quoted paths — remove the quotes (e.g., `#r MyLib.dll` instead of `#r "MyLib.dll"`)
- `project.json` no longer recognized by `dotnet restore` — use `PackageReference` format
- NuGet packages with no runtime assets excluded from `deps.json`
- `ToolCommandName` not set for non-tool packages
- HTTP sources in `dotnet package list`/`dotnet package search` now error (use HTTPS)

## Behavioral Changes

### `dotnet new sln` defaults to SLNX file format

`dotnet new sln` now generates an XML-based `.slnx` file instead of the classic `.sln` format:
```xml
<Solution>
</Solution>
```
**Mitigation:** Use `dotnet new sln --format sln` for the classic format. Ensure your tooling supports SLNX (see [IDE / Visual Studio compatibility](#ide--visual-studio-compatibility) below).

### IDE / Visual Studio compatibility

- **Minimum Visual Studio version for .NET 10:** Visual Studio 2026 (18.x) is required for official IDE support when targeting `net10.0` (including MSBuild targets, Roslyn analyzers, and design-time support). Older releases such as Visual Studio 2022 (17.x) do not officially support targeting `net10.0`. See [.NET SDK, MSBuild, and Visual Studio versioning](https://learn.microsoft.com/dotnet/core/porting/versioning-sdk-msbuild-vs) for the official compatibility matrix.
- **Symptoms on older Visual Studio versions:** `net10.0` may be missing from the target framework selector or fail to load/build properly with the .NET 10 SDK.
- **Mitigations:** Upgrade to Visual Studio 2026 (18.x), or build and test from the command line using the .NET 10 SDK pinned via `global.json` (note that IDE-level design-time support still requires a supported IDE).
- **SLNX tooling support:**
  - **IDE support:** Preview `.slnx` support appeared in Visual Studio 2022 17.12, stabilized in Visual Studio 2022 17.14, and is integrated natively in Visual Studio 2026. On preview Visual Studio 2022 builds, opening `.slnx` files requires enabling **Tools > Options > Environment > Preview Features > Use Solution File Persistence Model** (see [Introducing .slnx support in the .NET CLI](https://devblogs.microsoft.com/dotnet/introducing-slnx-support-dotnet-cli/)).
  - **Build/CI minimum:** Building `.slnx` files with MSBuild requires **Visual Studio or Build Tools 17.13+** (see [New, simpler solution file format](https://devblogs.microsoft.com/visualstudio/new-simpler-solution-file-format/)).
  - **CLI support:** `.NET SDK 9.0.200+` introduced `.slnx` support (`dotnet sln migrate`). If any developer or CI environment uses older tooling without `.slnx` support, keep the classic format via `dotnet new sln --format sln`.

### Other behavioral changes

- `--interactive` defaults to `true` in user scenarios — use `--interactive false` in scripts
- CLI diagnostic output now goes to stderr
- Tool packages now include RID-specific content
- Default workload management mode is 'workload sets' (not 'loose manifests')
- `EnableDynamicNativeInstrumentation` defaults to false for code coverage
- `dotnet package list` performs restore before listing
- `dotnet tool install --local` creates manifest by default
- `dotnet watch` logs to stderr instead of stdout
- `PrunePackageReference` privatizes direct prunable references (`PrivateAssets="All"`)
- SHA-1 fingerprints deprecated in `dotnet nuget sign` — use SHA-256
- `MSBUILDCUSTOMBUILDEVENTWARNING` escape hatch removed
- MSBuild custom culture resource handling changed
- `NUGET_ENABLE_ENHANCED_HTTP_RETRY` env var removed (enhanced retry always on)
- NuGet logs errors for invalid package IDs
