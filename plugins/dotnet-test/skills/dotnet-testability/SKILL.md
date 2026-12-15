---
name: dotnet-testability
description: >-
  ALWAYS USE for C#/.NET (.cs/.csproj/.sln) testability audits or production seams: locating or replacing DateTime.Now/UtcNow, DateTimeOffset, Task.Delay, File.*, Environment.*, Guid, Random, HttpClient, Console, or Process calls; adopting TimeProvider, IFileSystem, IHttpClientFactory, minimal wrappers, or AsyncLocal seams that preserve static APIs and nested/parallel scopes; migrating static calls with constructor injection, DI wiring, DateTimeKind preservation, and replacing temp-file/real-I/O tests with fakes; unblocking a deterministic test with the smallest production seam. Production edits require explicit opt-in. DO NOT USE for calls already using an injected dependency (IFileSystem, TimeProvider, IHttpClientFactory), even if asked to "generate a wrapper" (use test-authoring for tests); non-C#/.NET code; runs (dotnet-test-runner); reviews (test-review); framework migration.
license: MIT
---

# .NET Testability

Find or remove a specific obstacle to deterministic C# tests without changing unrelated production behavior.

## Boundaries

- **C# only.** Confirm that the requested scope contains relevant C# code. An unrelated C# project in a mixed-language workspace does not qualify a non-C# target.
- **Production edits are opt-in.** An audit or request for tests alone does not authorize a production change. Refactor only when the user explicitly requests testability changes or allows a seam and repository rules permit it.
- **No second seam.** If the target call already uses a dependency supplied by a caller or DI, stop without edits; use `test-authoring` if the user wants tests through it. An injected concrete `HttpClient` is testable via a controlled handler. In a wider audit, exclude the already-injectable calls and continue only for the remaining scope.
- **Ignore generated code.** Never scan or edit `*.g.cs`, `*.Designer.cs`, generated outputs, `obj/`, or `bin/`.

## Intent → Reference

Read only the first matching workflow. Select by the requested deliverable, not by the API name. A test of one specific behavior takes precedence over seam delivery when seam selection is open; a fake that only demonstrates substitution is part of seam delivery.

| Intent | Reference |
|---|---|
| Locate, count, or rank hard-to-test dependencies; no edits | [references/detect-static-dependencies.md](references/detect-static-dependencies.md) |
| Mechanically replace scoped static calls with a named or existing seam and wire real callers; stop if the named abstraction is unavailable | [references/migrate-static-to-wrapper.md](references/migrate-static-to-wrapper.md) |
| Deliver a deterministic test of one behavior, when the user permits a minimal seam and leaves seam selection open | [references/testability-obstacle.md](references/testability-obstacle.md) |
| Deliver a seam: choose, create, or adopt one with default wiring or a signature-preserving override | [references/generate-testability-wrappers.md](references/generate-testability-wrappers.md) |

## Workflow

1. Locate the narrowest requested production scope. Trace how the dependency enters the target before assuming it needs a seam. Apply the boundaries above before reading a reference.
2. Follow the selected reference. If it is unavailable, state which workflow is blocked; do not substitute a different workflow.
3. If editing, preserve signatures unless an API change is authorized, and preserve behavior, including the exact number, order, and location of reads. Never hoist or combine reads in a mechanical refactor. Preserve values and `DateTimeKind`, never using `.DateTime` to replace a UTC or local read:

   ```csharp
   var utcNow = timeProvider.GetUtcNow().UtcDateTime;       // DateTime.UtcNow
   var localNow = timeProvider.GetLocalNow().LocalDateTime; // DateTime.Now
   ```

4. If editing, verify affected production paths: host registration (such as `Program.cs` or its registration extension), factories, manual `new` sites, or the real default behind a static API. An instantiable class does not need a DI container to receive a dependency. Build affected code and run the narrowest applicable tests. Prefer the repository's documented test command. Otherwise, where `dotnet test` is valid, use `dotnet test <affected-test-project.csproj>` in VSTest command mode or `dotnet test --project <affected-test-project.csproj>` in native Microsoft.Testing.Platform mode. Load `dotnet-test-runner` only when command or flag selection is unresolved or explicitly requested as a deliverable. A runnable command that covers the requested scope resolves selection; knowing the test subset alone is not a reason to load the skill. Report what actually ran and passed, or name the blocker. An audit needs reconciled findings, not a build.
