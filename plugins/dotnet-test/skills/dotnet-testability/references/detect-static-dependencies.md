# Audit hidden dependencies in C# code

Report concrete, hard-to-control production dependencies without editing files. Take an optional target path, exclusion globs, and category filter. Honor every supplied filter.

## 1. Inventory source files

- Resolve workspace-relative paths in the workspace; a relative path is enough to start. For a file, inspect that file. For a directory, recurse. For a `.csproj`, determine its C# sources (project directory by default; honor compile includes/excludes). For a `.sln`, enumerate its C# projects and deduplicate shared files. With no scope, cover all eligible C# source in the workspace, not just the first project.
- Scan every eligible production file, including those with no findings. Exclude test projects, generated code (`*.g.cs`, `*.Designer.cs`, files with generated-code headers), `obj/`, `bin/`, and user-excluded paths before counting files or occurrences.
- Start with a recursive, line-numbered content search in that inventory. Search for dependency members, not the `static` modifier: lambdas, LINQ, callbacks and interpolated strings can all hide calls. Check aliases, `using static`, multiline invocations, and symbols that share framework type or member names.
- If a reader fails on a discovered file, use another available reader or the search output only after confirming a tool/transport/path-normalization failure and that the canonical path is within the workspace. Do not fall back on content-exclusion, permissions, policy, boundary, or unknown errors. Complete the audit in this turn. If any file remains uninspected, do not count it as scanned; report the verified partial coverage and the exact limitation.

## 2. Verify candidates and classify occurrences

| Category | Candidates | Typical seam when needed |
|---|---|---|
| Time / scheduling | `DateTime.Now`, `DateTime.UtcNow`, `DateTime.Today`, `DateTimeOffset.Now`, `DateTimeOffset.UtcNow`, wall-clock `Task.Delay`, timed `CancellationTokenSource`, `PeriodicTimer` | `TimeProvider` with provider-aware overloads where supported |
| Filesystem | `File.*`, `Directory.*`, `Path.GetTempPath`, I/O via `FileInfo` or `DirectoryInfo` (for example `LastWriteTimeUtc`), `new StreamReader(path)` | `IFileSystem` from System.IO.Abstractions or the repository's store |
| Environment | `Environment.GetEnvironmentVariable`, `SetEnvironmentVariable`, `MachineName`, `UserName`, `CurrentDirectory`, `Exit` | Minimal `IEnvironmentProvider` |
| Network | `new HttpClient`, `GetAsync`, `PostAsync`, `SendAsync` on a locally acquired client | Inject `HttpClient` with a controllable handler; use `IHttpClientFactory` for production composition where appropriate |
| Console | `Console.Write`, `WriteLine`, `ReadLine`, `ReadKey` | Minimal `IConsole`, or `ILogger` if the behavior is only logging |
| Process | `Process.Start`, `GetCurrentProcess`, `GetProcessesByName` | Minimal `IProcessRunner` or operation-specific provider |
| Randomness / identity | Unseeded `new Random`, `Random.Shared`, `Guid.NewGuid` | Inject a value-producing delegate, `Random`, or a minimal identity provider |
| Culture / serialization | `CultureInfo.CurrentCulture`, `CurrentUICulture`, fixed use of `JsonSerializer.Serialize` or `Deserialize` | Pass culture or serializer options explicitly; recommend a serializer seam only if the behavior needs substitution |

Treat search matches as candidates. Trace receiver provenance before counting instance calls: a dependency supplied via a constructor, method parameter, property, or DI can already be substituted. In particular, do not count calls made through an injected `HttpClient` or a client supplied by an injected factory. Count an owned client construction and a separate outbound operation as distinct sites when both are present. Describe I/O through an instance as a hidden dependency, not as a static call.

Exclude deterministic helpers such as `Path.Combine`, `Path.GetFileName`, `Path.GetExtension`, `Math.*`, and `string.*`; note them separately only when useful. Report a hard-coded serializer choice as culture/serialization coupling, distinct from nondeterministic I/O; do not imply that serializing fixed inputs and options is nondeterministic.

Check the target framework and existing references before recommending APIs: `TimeProvider` is built into .NET 8+, available to supported older targets through `Microsoft.Bcl.TimeProvider`; otherwise suggest a compatible existing clock or minimal `ISystemClock`. Flag repeated time reads in one logical operation as a possible consistency issue (for example, creation time and expiry may drift). Count each original read separately; recommend sharing one captured instant only as a separate behavior change, not as part of a mechanical migration.

## 3. Reconcile one occurrence ledger

Record one row per verified source occurrence, with category, member, `file:line` (column if needed to distinguish same-line calls), and suggested seam. Derive all category, pattern, and file counts from this ledger. Keep **files scanned**, **affected files**, and **call sites** separate. Each complete aggregation must sum to the same grand total; no verified site belongs in a separate section outside that total. Rank patterns and affected files by frequency. Label any requested top-N truncation as a subset, with its omitted count or subtotal.

## 4. Report

For a focused request, give the relevant counts and each location; do not expand the report into an all-category audit. For a comprehensive request, include:

```text
Scope and exclusions | files scanned | affected files | total call sites
Category | site count | suggested seam
Pattern | site count | affected files
File | site count | categories
Occurrence | category | member | file:line | suggested seam
```

Give a brief first migration priority if asked or useful: weigh frequency against an available, low-risk seam. If nothing remains, report zero and which existing seams or pure helpers were excluded. For a separate, authorized follow-up, first-time adoption is covered by `references/generate-testability-wrappers.md`; mechanical changes to an available seam by `references/migrate-static-to-wrapper.md`. Do not load either for the audit.
