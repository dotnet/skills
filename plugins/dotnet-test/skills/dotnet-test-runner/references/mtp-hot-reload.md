# MTP Hot Reload for Iterative Test Fixing

Set up and use a long-lived Microsoft Testing Platform host that applies code
edits and automatically reruns tests.

**Contents:** scope and response sizing · platform check · package and
activation · persistent host and filters · rude-edit recovery · validation.

## When to Use

- User explicitly asks for test hot reload
- User wants a host to stay running and automatically rerun after repeated edits
- User needs to set up MTP hot reload in their project

## When Not to Use

- User needs to write or edit tests (`test-authoring`)
- User needs a read-only test diagnosis (`test-review`)
- User asks about Visual Studio or VS Code Test Explorer hot reload or an IDE-integrated rerun experience (different feature, not MTP console-host hot reload)
- User asks whether the editor can auto-rerun affected tests after source edits without using an MTP console host
- User wants one normal run without rebuilding (see [command selection](run-tests.md))
- User needs CI/CD pipeline configuration

## Inputs

| Input | Required | Description |
|-------|----------|-------------|
| Test project path | No | Path to the test project (.csproj). Defaults to current directory. |
| Failing test name or filter | No | Specific test(s) to iterate on |

## Response sizing

- If setup is already complete and the user asks only which command to use,
  return one `dotnet run --project <path>` command with the framework option
  from Step 1 if applicable, and one sentence explaining that it starts the
  persistent host. Do not repeat package, launch profile, or rude-edit guidance.
- If the package is already installed, show only the remaining enable-and-run
  steps. Do not suggest reinstalling it or add optional persistence/recovery
  paths unless requested.
- For a named test, identify the framework and return one runnable command with
  that framework's filter syntax. Never substitute MSTest/NUnit `--filter` for
  xUnit v3 `--filter-method` or TUnit `--treenode-filter`.
- A directly launched MTP host is itself the persistent watcher: `dotnet run`
  stays alive and the HotReload extension reacts to edits. Use `dotnet watch run`
  only for the explicit MTP restart fallback below.

## Workflow

For an advisory request, use read-only file tools and give the requested
instructions without running commands or applying changes. Change package or
launch-profile configuration only when asked to set up hot reload.

### Step 1: Check direct-host eligibility before changing anything

Use the [platform detection](platform-detection.md) evaluated-property procedure
before changing anything or giving a launch command. Check whether the target
can run directly as an MTP executable: its MTP runner must be enabled (for
example, xUnit v3, MSTest, NUnit, or TUnit) with final `OutputType=Exe`. For a
multi-targeted project, check the requested target or choose an eligible one
if none was requested. When launching a multi-targeted project, pass
`--framework <TFM>` before any `--` so it runs the selected target.

If the target qualifies, continue to Step 2 even if `dotnet test` uses VSTest
or cannot run the project. On SDK 10+, `global.json`'s `test.runner` selects
`dotnet test` command mode. `TestingPlatformDotnetTestSupport` is a prerequisite
for the VSTest-to-MTP bridge where supported. Neither is required to launch the
MTP host directly with `dotnet run`.

If the requested target is ineligible or no target qualifies (for example,
the project is VSTest-only), name the blocker and stop MTP setup. Do not install
the extension, change configuration, or suggest an MTP launch or implicit
migration. For an SDK-style project that can run on VSTest via `dotnet test`
as configured, offer:

```shell
dotnet watch --project <project-path> test
```

This rebuilds and reruns tests when files change; it is not MTP hot reload.
For an exact one-shot test command, see [command selection](run-tests.md).

### Step 2: Add the hot reload NuGet package

First inspect the effective package references. If
`Microsoft.Testing.Extensions.HotReload` is already installed, preserve its
version and skip this step. Otherwise install it:

```shell
dotnet add <project-path> package Microsoft.Testing.Extensions.HotReload
```

> **Note**: When using `Microsoft.Testing.Platform.MSBuild` (included transitively by MSTest, NUnit, and xUnit runners), the extension is auto-registered when you install its NuGet package -- no code changes needed.

### Step 3: Enable hot reload

Hot reload is activated by setting the `TESTINGPLATFORM_HOTRELOAD_ENABLED` environment variable to `1`.

**Option A -- Set it in the shell before running tests:**

```shell
# PowerShell
$env:TESTINGPLATFORM_HOTRELOAD_ENABLED = "1"

# bash/zsh
export TESTINGPLATFORM_HOTRELOAD_ENABLED=1
```

**Option B -- Add it to `launchSettings.json` (recommended for repeatable use):**

Create or update `Properties/launchSettings.json` in the test project:

```json
{
  "profiles": {
    "<ProjectName>": {
      "commandName": "Project",
      "environmentVariables": {
        "TESTINGPLATFORM_HOTRELOAD_ENABLED": "1"
      }
    }
  }
}
```

### Step 4: Run the tests with hot reload

Run the test project directly (not through `dotnet test`) to use hot reload in console mode:

```shell
dotnet run --project <project-path>
```

To filter to specific failing tests, pass the filter after `--`. Read the
[filter syntax reference](filter-syntax.md) only when the examples below do not
resolve the framework's syntax:

| Framework | Filter syntax |
|-----------|--------------|
| MSTest | `dotnet run --project <path> -- --filter "FullyQualifiedName~TestMethodName"` |
| NUnit | `dotnet run --project <path> -- --filter "FullyQualifiedName~TestMethodName"` |
| xUnit v3 | `dotnet run --project <path> -- --filter-method "*TestMethodName"` |
| TUnit | `dotnet run --project <path> -- --treenode-filter "/*/*/ClassName/TestMethodName"` |

The test host will start, run the tests, and **remain running** waiting for code changes.

### Step 5: Iterate on the fix

1. Keep the host running while the user edits test or production code in their
   editor; this workflow does not modify source.
2. The test host detects supported changes and reruns the affected tests.
3. Check updated results in the console after each edit.

> **Important**: Hot reload currently works in **console mode only**. There is no support for hot reload in Test Explorer for Visual Studio or Visual Studio Code.

#### Unsupported edits and rude edits

Method-signature changes, new types, and other unsupported edits cannot be
applied to the active process. Never imply that the stale host picked them up.

For a directly launched MTP host:

1. Preserve the exact command, profile, environment, filter, and arguments that
   started the current host.
2. Stop it with `Ctrl+C`.
3. Rebuild the same project: `dotnet build <project-path>`.
4. Rerun the **same original host command**. Do not replace an unknown existing
   invocation with a generic `dotnet run` command.

If repeated unsupported edits are expected, offer a watch-managed restart
fallback:

```shell
# PowerShell
$env:TESTINGPLATFORM_HOTRELOAD_ENABLED = "1"
$env:DOTNET_WATCH_RESTART_ON_RUDE_EDIT = "1"
dotnet watch --project <project-path> run -- <existing-MTP-arguments>
```

`dotnet watch` restarts the process when a rude edit cannot be applied. Without
the auto-restart variable, accept the restart prompt or press `Ctrl+R`. Preserve
any existing test filter after `--`.
`DOTNET_WATCH_RESTART_ON_RUDE_EDIT` is a documented .NET SDK switch, not an MTP
extension setting. When correctness may be questioned, cite the `dotnet watch`
documentation and say that it makes the watcher restart instead of prompting.
Never omit the original filter or replace the requested watch-managed fallback
with a one-shot `dotnet run`.

### Step 6: Finalize

When the requested hot-reload session is complete and all tests pass:

1. Stop the test host (Ctrl+C)
2. Use [command selection](run-tests.md) when the user requests an exact
   one-shot validation command, flags, filter, TRX, or dump
3. Optionally remove `TESTINGPLATFORM_HOTRELOAD_ENABLED` from the environment or keep `launchSettings.json` for future use

## Validation

- [ ] The selected target can run directly as an MTP executable
- [ ] `Microsoft.Testing.Extensions.HotReload` package is installed
- [ ] `TESTINGPLATFORM_HOTRELOAD_ENABLED` environment variable is set to `1`
- [ ] Tests run and the host remains active waiting for changes
- [ ] Code changes are picked up without manual restart
