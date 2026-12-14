# Migrate static call sites to an available abstraction

Contents: [Preflight](#1-preflight-before-editing) · [Replace](#2-preserve-behavior-and-wire-production) · [Test](#3-adapt-affected-tests) · [Verify](#4-reconcile-and-report)

## 1. Preflight before editing

1. Resolve the requested file, namespace, or project in the workspace. Inventory eligible production `.cs` files and lock the exact member set and every in-scope occurrence (`file:line`). If the user names `DateTime.UtcNow`, leave `DateTime.Now` alone. Leave explicitly intentional or excluded sites alone unless specifically included; record them separately. Only touch other files for the necessary authorized construction, registration, or test changes.
2. Prove the named abstraction is available to every affected target framework. For `TimeProvider`, check for .NET 8+ or a referenced `Microsoft.Bcl.TimeProvider`; for `IFileSystem`, check for the actual `System.IO.Abstractions` reference. For a custom seam, locate its definition, matching members, and real default. A published package or an interface in an unreferenced project does not count. If the named abstraction is missing, **stop before any edit**. Report the missing prerequisite and separate authorization needed to add it. Do not add a package, create a lookalike, switch to another abstraction, or silently start `references/generate-testability-wrappers.md` instead.
3. Trace the target receiver and the actual production composition: host registration in `Program.cs`, `Startup.cs` or an extension, factories, and manual `new` sites. An already-injected target dependency needs no migration. If the class has an injected abstraction but bypasses it with an in-scope static call, reuse that abstraction for the bypass; do not add another injection. Confirm the real implementation is available and the necessary wiring is within the authorized scope.

Repository-backed work starts with discovery, not a request to paste readable files. If a reader/editor is unavailable, use a fallback only for confirmed availability, transport, or path-normalization failures on a canonical in-workspace path. Never try another method after content-exclusion, permission/policy, boundary, or unknown errors. For an edit fallback reread the affected region, require exact expected text and match count, abort on mismatch, then inspect the diff.

## 2. Preserve behavior and wire production

Choose the same constructor style as nearby code (ordinary constructor and readonly field or a supported primary constructor), preserving existing signatures unless an API change is authorized. Reuse existing registration when correct; otherwise register the real instance/adapter at the actual composition root and update each affected factory or `new` site. A host may register `services.AddSingleton(TimeProvider.System)`; a manually composed library can pass `TimeProvider.System` explicitly. Do not introduce a container or leave a broken real caller. Do not widen a public API merely for test access.

| Original | Mechanical replacement |
|---|---|
| `DateTime.UtcNow` | `_timeProvider.GetUtcNow().UtcDateTime` |
| `DateTime.Now` | `_timeProvider.GetLocalNow().LocalDateTime` |
| `DateTime.Today` | `_timeProvider.GetLocalNow().LocalDateTime.Date` |
| `DateTimeOffset.UtcNow` / `DateTimeOffset.Now` | `_timeProvider.GetUtcNow()` / `_timeProvider.GetLocalNow()` |
| `File.ReadAllText(path)` | `_fileSystem.File.ReadAllText(path)` or the equivalent member on the named store |
| `File.Exists(path)` / `Directory.Exists(path)` | `_fileSystem.File.Exists(path)` / `_fileSystem.Directory.Exists(path)` |
| `Environment.GetEnvironmentVariable(name)` | `_environment.GetEnvironmentVariable(name)` |
| `Console.WriteLine(message)` | `_console.WriteLine(message)` |
| `Process.Start(info)` | The existing runner's equivalent operation |

Add the required namespace (`System` for time, `System.IO.Abstractions` for filesystem, `System.Net.Http` for HTTP, or the custom wrapper namespace). Match the original expression and surrounding type, timezone, exception and cancellation behavior. Keep the original implicit conversion when a `DateTime` read was implicitly converted to `DateTimeOffset`; when the original read is already `DateTimeOffset`, keep it as such. Replace each read in place. Do not merge two reads into a `now` local, move a read across a branch or out of a loop, or change public member types.

**Static API that must remain static.** Do not convert it to an instance type or add parameters. Put the already available abstraction in an `AsyncLocal` override slot, provide the real production fallback (for example `TimeProvider.System`), and replace reads one-for-one through the selected provider. Capture the old value when setting the slot, return an idempotent disposable that restores it, and dispose in LIFO order in the originating flow. For example:

```csharp
private static readonly AsyncLocal<TimeProvider?> s_override = new();
private static TimeProvider Clock => s_override.Value ?? TimeProvider.System;

internal static IDisposable OverrideClock(TimeProvider provider)
{
    if (provider is null)
        throw new ArgumentNullException(nameof(provider));
    var previous = s_override.Value;
    s_override.Value = provider;
    return new RestoreScope(() => s_override.Value = previous);
}

private sealed class RestoreScope(Action restore) : IDisposable
{
    private Action? _restore = restore;
    public void Dispose() => Interlocked.Exchange(ref _restore, null)?.Invoke();
}
```

Adapt the snippet to the supported language level. Keep the override at the narrowest visibility the exact test assembly can use. Do not depend on startup mutation, `[ThreadStatic]`, a mutable stack in the slot, or a mutable fake shared by parallel flows.

## 3. Adapt affected tests

Update affected test constructor calls and keep the existing test framework and assertion style. Supply `FakeTimeProvider` (`Microsoft.Extensions.TimeProvider.Testing`), seeded `MockFileSystem` (`System.IO.Abstractions.TestingHelpers`), or a simple fake of the named custom seam. When new test packages are not authorized, use an existing or hand-written compatible fake. Assert a configured value and keep the original null/fallback or error cases where observable (for example, a null environment lookup still selects `"production"`). Do not just make tests compile.

If asked to replace tests using real files or environment state, search affected unit tests afterward for real-disk, temp-file, and environment-mutation APIs. Leave intentional integration tests outside scope untouched. For the static path, execute focused tests that show substitution, nested restoration and overlapping independent async flows, using fresh fakes per flow.

## 4. Reconcile and report

- Rerun the same exact-member search after editing. Require zero unmatched in-scope occurrences; account separately for explicitly excluded sites and any intentional real default adapter. Compare changed files to the inventory and verify sites or files named outside scope still preserve their original content.
- Build the affected production project. Run applicable tests using the command selection rule in `SKILL.md`; if the request requires tests or the migration introduces a static ambient override, add focused tests as needed and run them. Use `test-authoring` if test project scaffolding is needed. With no applicable tests and neither requirement, report build-only evidence and say no tests were run. Fix an import, type ambiguity, or stale constructor invocation rather than widening the migration; report any unresolved restore or dependency blocker. A successful build or an exit-zero run with no tests discovered does not prove test execution.
- Report the number of sites actually replaced out of the requested total, named files/sites verified untouched, and real production wiring, based on the diff. Separately report the test cases exercised and actual build/test commands and outcomes; name blockers for any validation not completed.
