# Select and adopt a testability seam

Contents: [Gate and select](#1-gate-and-select) · [Adopt](#2-adopt-the-seam) · [Static APIs](#3-preserve-an-immutable-static-api) · [Verify](#4-verify-the-deliverables)

## 1. Gate and select

Read the requested consumer, its actual static calls, target framework(s), package policy, and real construction path. If the target call already uses a dependency supplied by the caller or DI, stop without edits: no wrapper, registration, project, or new test for a wrapper-only request. If the user wants tests through the existing seam, use `test-authoring`. When adopting a seam for an in-scope static call that bypasses a suitable injected dependency, reuse that dependency rather than adding another injection. If the request is mechanical call-site replacement to a named or existing abstraction, the correct workflow is `references/migrate-static-to-wrapper.md`, not first-time generation.

| Dependency | First choice |
|---|---|
| Time | `TimeProvider` built into .NET 8+; `Microsoft.Bcl.TimeProvider` on supported older targets when allowed; a minimal `ISystemClock` only when a compatible provider is unavailable |
| HTTP | `HttpClient` with a configurable handler, composed via `IHttpClientFactory` and typed clients where available (`Microsoft.Extensions.Http` when needed) |
| Filesystem | `IFileSystem` and `FileSystem` from `System.IO.Abstractions` when dependency policy permits |
| Environment / console / process | Minimal `IEnvironmentProvider`, `IConsole`, or `IProcessRunner`, following the repository's naming and lifetime conventions |

For an instantiable consumer, prefer constructor injection and preserve existing signatures unless an API change is authorized. For adoption, update real manual construction or use the existing container. For wrapper-only delivery, use the integration steps below as examples and follow the edit limits in §4. The absence of a DI package is not a reason to use an ambient seam or add a container. For a static API that must retain its shape, or if constructor injection would require an unauthorized signature change, use the scoped override below. Do not introduce a package without authorization; if the request is advice-only, show the required packages and exact integration points without editing.

## 2. Adopt the seam

**Time.** Inject `TimeProvider`, use the Kind-preserving conversions from `SKILL.md`, and wire `builder.Services.AddSingleton(TimeProvider.System)` in the real host, or supply `TimeProvider.System` explicitly at construction. Use `Microsoft.Extensions.TimeProvider.Testing` (`Microsoft.Extensions.Time.Testing` namespace) if already referenced or authorized; otherwise use a compatible fake. Pin the fake to a known instant and assert a real time-dependent outcome, not the construction of the fake. For example, with a policy whose expiry uses `>=`:

```csharp
var time = new FakeTimeProvider(new DateTimeOffset(2026, 1, 15, 0, 0, 0, TimeSpan.Zero));
var policy = new ExpirationPolicy(time);
var expiry = time.GetUtcNow().AddMinutes(1);
Assert.False(policy.IsExpired(expiry));
time.Advance(TimeSpan.FromMinutes(1));
Assert.True(policy.IsExpired(expiry));
```

**HTTP.** Register `builder.Services.AddHttpClient<MyService>()` in the real host (or follow the existing named-client convention), inject its `HttpClient` into the consumer, and preserve the operation's cancellation behavior. Do not wrap an already injectable client. Use a complete fake `HttpMessageHandler` returning a new deterministic response per call; assert the consumer's result without network access.

```csharp
sealed class StubHandler : HttpMessageHandler
{
    protected override Task<HttpResponseMessage> SendAsync(
        HttpRequestMessage request, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("{\"status\":\"ready\"}")
        });
    }
}
```

If adopting a typed client, exercise its production registration pipeline: run the existing registration against a `ServiceCollection`, override its primary handler on the same typed/named client, resolve the consumer and call it. A manually constructed client proves the consumer but not the requested registration.

**Filesystem.** Use existing or authorized references to `System.IO.Abstractions` in production and, for `MockFileSystem`, `System.IO.Abstractions.TestingHelpers` in tests. Use `fileSystem.File` or `fileSystem.Directory` on the injected `IFileSystem`. Register `builder.Services.AddSingleton<IFileSystem, FileSystem>()` or pass `new FileSystem()` in manual composition. Seed the fake filesystem at the path used by the consumer before asserting on a read, or inspect the fake store after a write. Do not also generate a second filesystem interface.

**Custom.** Expose only operations the consumer needs; delegate the default directly to the real API. For a process that is started and awaited only to return an exit code, expose one `Run` operation rather than leaking a stateful `Process` lifecycle. Put the interface and implementation where analogous abstractions live, or next to the consumer. For a stateless wrapper register `builder.Services.AddSingleton<IEnvironmentProvider, EnvironmentProvider>()` in the existing host, replacing the type names as needed; use a shorter compatible lifetime when the wrapper holds per-operation or per-request state. In a console test, supply input through a fake, capture the prompt, and assert the resulting behavior.

```csharp
internal interface IEnvironmentProvider
{
    string? GetEnvironmentVariable(string name);
}

internal sealed class EnvironmentProvider : IEnvironmentProvider
{
    public string? GetEnvironmentVariable(string name) =>
        Environment.GetEnvironmentVariable(name);
}
```

Match the consumer's accessibility and preserve overloads, nullable returns and fallback behavior rather than translating them in the adapter.

## 3. Preserve an immutable static API

Keep the public signature and default behavior. This clock uses an internal override; for a different dependency, store its provider or value instead and retain its original production default. Do not add a DI registration for an override slot.

```csharp
public static class Clock
{
    private static readonly AsyncLocal<TimeProvider?> s_override = new();

    public static DateTime UtcNow =>
        (s_override.Value ?? TimeProvider.System).GetUtcNow().UtcDateTime;

    internal static IDisposable Override(TimeProvider provider)
    {
        if (provider is null)
            throw new ArgumentNullException(nameof(provider));
        var previous = s_override.Value;
        s_override.Value = provider;
        return new Scope(() => s_override.Value = previous);
    }

    private sealed class Scope(Action restore) : IDisposable
    {
        private Action? _restore = restore;

        public void Dispose() => Interlocked.Exchange(ref _restore, null)?.Invoke();
    }
}
```

Match the repository's language level (use a regular constructor if primary constructors are unavailable). Dispose scopes in reverse order in the flow where they were installed, using `using` so exception unwinding restores the previous value. `AsyncLocal` flows across `await`; `[ThreadStatic]` does not. Do not put a mutable stack/list in the slot or share a mutable fake from a parent flow: install a fresh fake inside each parallel flow. Check visibility by compiling the actual test project; use existing friend-assembly access or `InternalsVisibleTo` for the exact test assembly when necessary to keep the seam internal, not an unauthorized public override.

## 4. Verify the deliverables

- **Wrapper only:** Supply the interface and real implementation for a custom wrapper, or the selected standard seam and its real default. Include exact registration or manual composition and a substitution example. Add live registration only if requested and an existing registration surface is available. Leave consumer call sites and repository tests unchanged; build any edited project.
- **Adoption:** Show the actual package references, use the seam in the requested consumer, and verify every changed constructor call and real DI/default path. For a static seam, prove substitution, restoration after nested `using` scopes, and isolation across overlapping async flows. Build the affected project and run the focused fake-backed tests using the command selection rule in `SKILL.md`.

Distinguish executed tests from illustrative fragments, and name any dependency or execution blocker instead of claiming validation. An injectable class with broken production construction, a test with no meaningful fake-backed assertion, or a zero-test run does not complete the adoption.
