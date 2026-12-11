# Unblock one deterministic behavior test

Start with the exact behavior to prove. Use this workflow only when the user permits a production seam, deterministic testing is blocked by an ambient operation, and the user has not selected the seam.

## 1. Prove the obstacle

Read the requested production path, existing tests, and construction path. Name the exact operation the test cannot control and the observable behavior it must preserve. Do not run a repository-wide audit for a single-class request. If a fake can already be supplied, make no production edit and use `test-authoring`. A named-seam call-site migration instead belongs to `references/migrate-static-to-wrapper.md`.

## 2. Select the smallest seam

| Blocker | Seam |
|---|---|
| Current time or timers | `TimeProvider` with `FakeTimeProvider` where supported |
| One filesystem read/write | Existing repository abstraction if appropriate; otherwise one delegate such as `Action<string, string>` for `File.WriteAllText` if conventions allow, a one-member interface, or already accepted `System.IO.Abstractions` |
| HTTP | Supply an injectable `HttpClient` with a controlled handler or use the repository's `IHttpClientFactory` convention |
| Identity or randomness | For one generated value, inject `Func<Guid>` or `Func<int>` with the real generation/range in the production default. Expose range arguments only if they are behavior the test must verify; use `Random` or a minimal generator for multiple operations/state |
| Environment, console, process | A delegate or minimal operation-shaped interface; no full API mirror |

Default to constructor injection for an instance class. Preserve the existing public construction surface: for example, keep a public parameterless constructor with real defaults and add an internal delegate/provider constructor if needed. Do not add a public optional test parameter. Add `InternalsVisibleTo` only if an internal seam is necessary to preserve the API, no existing access works, and the exact test assembly is known.

For a static API that must keep its shape and cannot receive a parameter, store the provider/value in `AsyncLocal`, with a real default when no override is installed. At installation, capture the previous value and return an idempotent disposable that restores it. Dispose in LIFO order in the flow that installed the override, using `using` so exception unwinding also restores it. This works for clocks, filesystem, environment, identity, and random generators. `[ThreadStatic]` does not flow across `await`. A mutable stack/list in an `AsyncLocal` slot can still be shared across child flows; store the provider directly and create a fresh mutable fake in each parallel flow.

```csharp
var previous = s_provider.Value;
s_provider.Value = provider;
return new RestoreScope(() => s_provider.Value = previous);
```

`RestoreScope` must invoke its action at most once. Never reset the slot to `null` unconditionally; the prior value may be an outer override.

## 3. Keep production behavior and defaults

Delegate to the original API, with unchanged read count/order, exception behavior, paths, cancellation, timezone, and `DateTimeKind`. Keep `DateTimeOffset` reads as offsets and use the router's Kind-preserving conversions for `DateTime`. Move no business logic into the seam. Use a literal `\n` (or the format's specified separator) only if the requested contract is exact cross-platform serialized text; preserve platform-native newlines otherwise.

Update affected composition roots and manual factories so production still uses real resources. Pass `TimeProvider.System` explicitly from an existing factory rather than adding an optional provider parameter to it. Use the existing container if present; do not introduce one. Build the production project after wiring the seam so any compilation failure is isolated from new test code.

Use provider-aware overloads the target framework supports instead of inventing `IDelay`:

```csharp
Task.Delay(delay, timeProvider, cancellationToken);
new CancellationTokenSource(delay, timeProvider);
new PeriodicTimer(period, timeProvider);
```

## 4. Prove the behavior with controlled tests

Use the existing test project and inspect its packages, framework, global usings, and assertions. If no test project exists, use `test-authoring` to scaffold the needed project. Do not emulate a missing framework attribute or API in source.

- Use fixed or advanced fake time, in-memory file state, fake responses, and captured output. Do not use wall-clock waits, real or temp files, network, process environment mutations, real processes, or interactive console input.
- For delayed behavior, start the operation and prove it is incomplete. For a deadline, advance fake time to just before the deadline, assert it is still incomplete, then advance across it, await completion, and verify the result. Prove cancellation when requested.
- For nested overrides, use different values and assert the outer value returns after the inner scope exits. Prove exception restoration when requested. Deliberately overlap independent async flows and assert each retains its own fresh override across `await`; serial runs do not establish isolation.
- Assert the requested business result and an observable interaction or state showing the fake drove it. Cover each requested branch or edge case without copying or replacing existing tests. Check a production default with a test only when it can stay deterministic.

## 5. Verify the complete path

Confirm the affected production build passed and use the command selection rule in `SKILL.md` to run the narrowest tests that cover the requested behavior. Only run broader tests if requested, required by repository rules, or necessary for shared production composition. Verify that the requested tests passed by name or by a positive passing count from a run scoped to those tests. Fix discovery, imports, assertion or async shape before blaming the seam. A compile-only check, zero discovered tests, or any failing test is not success. For static overrides, require executed evidence of substitution, nested restoration, exception restoration when requested, and overlapping async isolation.

Review the diff for public API preservation, real default wiring, no unrelated edits, and no ambient I/O in the tests. Report a compact `Requirement | Evidence` table covering the seam, real wiring, exact test names, and actual build/test commands and results. Name any restore, build, or test blocker instead of claiming the requested behavior was verified.
