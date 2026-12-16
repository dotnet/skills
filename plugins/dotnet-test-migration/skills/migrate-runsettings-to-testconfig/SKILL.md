---
name: migrate-runsettings-to-testconfig
description: >
  Converts a .NET test project's .runsettings file to testconfig.json for
  Microsoft.Testing.Platform (MTP). USE FOR: "migrate/convert/replace
  .runsettings with testconfig.json"; translating MSTest, xUnit v3 or NUnit
  RunSettings sections, RunConfiguration, TestRunParameters, loggers and
  DataCollectors (code coverage, blame/hang dump) into mstest, xUnit,
  platformOptions, environmentVariables or commandLineOptions entries; error
  "Both '.runsettings' and '.testconfig.json' files have been detected";
  runsettings ignored after switching to MTP (xUnit v3 "Unknown option
  '--settings'"); testconfig.json settings not applied; sharing one
  testconfig.json across projects with --config-file. DO NOT USE FOR:
  switching the runner from VSTest to MTP (use migrate-vstest-to-mtp first;
  VSTest ignores testconfig.json), converting legacy .testsettings (use
  migrate-mstest-v1v2-to-v3), or authoring VSTest-only runsettings.
license: MIT
---

# .runsettings -> testconfig.json Migration

Move test configuration from a VSTest-era `.runsettings` file into `testconfig.json`, the
Microsoft.Testing.Platform (MTP) configuration file, without losing any setting that changes test
behavior. The outcome is: every runsettings entry is either translated, deliberately kept, or
reported as dropped with a reason; nothing references the old file unless it must stay; and the
tests produce the same results as before.

## When to Use

- A project already runs on MTP (or has just been switched) and still carries a `.runsettings`
- `dotnet test` fails with `Both '.runsettings' and '.testconfig.json' files have been detected`
- Settings from `.runsettings` stopped applying after enabling MTP
- Consolidating several projects onto one shared `testconfig.json`

## When Not to Use

- The project still runs on VSTest and the user wants to stay there. `testconfig.json` is read
  only by MTP; under VSTest it is silently ignored. Keep the `.runsettings` and explain; route the
  runner switch to `migrate-vstest-to-mtp`.
- Converting `.testsettings` (use `migrate-mstest-v1v2-to-v3`)

## Inputs

| Input | Required | Description |
|-------|----------|-------------|
| Test projects and runsettings | No | **Discover them yourself** (Step 1); ask only when nothing is found |

## Workflow

### Step 1: Inventory every consumer of the runsettings

Search the workspace (not only the `.runsettings` file itself) for:

- `*.runsettings` files
- `RunSettingsFilePath`, `--settings`, `-s <file>`, `TestingPlatformCommandLineArguments` in
  `*.csproj` and `Directory.Build.props/targets`
- `--settings`, `runSettingsFile`, `settingsFile` in CI files (`*.yml`, `*.yaml`) and scripts
- existing `testconfig.json` / `*.testconfig.json` files

### Step 2: Gate on platform, framework, and versions

Determine which runner **the existing command actually executes** for each consumer. Check the
SDK and `global.json` selected by that command and evaluate the final project properties
(`dotnet msbuild <project> -getProperty:UseVSTest,EnableMSTestRunner,EnableNUnitRunner,UseMicrosoftTestingPlatformRunner,TestingPlatformDotnetTestSupport,OutputType`).
Runner-capable packages or properties alone do not prove MTP execution:

- Native MTP `dotnet test` (`test.runner: Microsoft.Testing.Platform` on .NET 10+) needs a
  compatible MTP executable and no VSTest opt-out.
- `dotnet test` in VSTest command mode (including on SDK 8/9) reaches an MTP executable only
  when its framework runner is enabled and `TestingPlatformDotnetTestSupport=true`.
- If CI launches the executable directly, verify that executable uses MTP; the `dotnet test`
  bridge does not apply.

Confirm ambiguous cases against the actual invocation's runner output; a runsettings conflict
can fail an MTP run without making it a VSTest run. If a consumer is on VSTest and the user did
not ask to switch, or MTP execution is unconfirmed: **stop**, keep the runsettings, and say why.

Read the resolved versions from `obj/project.assets.json` (restore first if missing), because they
decide where each setting can go:

| Package | Version | Unlocks |
|---|---|---|
| MSTest | 3.7+ | `mstest` section in testconfig.json |
| MSTest | 3.9+ | Correct `mstest.parallelism.enabled` behavior |
| xUnit.net v3 | 3.0+ | `xUnit` section in testconfig.json when running on MTP |
| Microsoft.Testing.Platform | 1.5+ | `--config-file` |
| Microsoft.Testing.Platform | 2.3+ | `environmentVariables` and `commandLineOptions` sections |
| Microsoft.Testing.Platform | 2.4+ | `commandLineOptionDefaults` section |

Below MTP 2.3, anything mapped to `commandLineOptions` below goes into
`TestingPlatformCommandLineArguments` (MSBuild) or the CI command line instead.

### Step 3: Translate entry by entry

Use the tables below. **Never invent a key**: MSTest and MTP ignore unknown JSON keys and sections
silently, so a typo or guessed key looks like success. JSON keys are case-insensitive, and a file
containing the same key twice in different casing fails to load.

**MSTest section** (`<MSTest>` -> `"mstest"`, MSTest 4.x names):

Use the parallelism rows only on MSTest 3.9+. On 3.7 and 3.8, `parallelism.enabled`
changes test ordering instead of controlling parallelism. If the runsettings controls
parallelism on those versions, keep the active MSTest runsettings and do not add an `mstest`
JSON section, or upgrade MSTest before translating it. Do not split MSTest settings between
the two files.

| runsettings | testconfig.json |
|---|---|
| `Parallelize/Workers` | `mstest.parallelism.workers` **plus** `"enabled": true` (the XML element implied enablement; JSON does not) |
| `Parallelize/Scope` `MethodLevel` / `ClassLevel` | `mstest.parallelism.scope` `"method"` / `"class"` |
| `RunConfiguration/DisableParallelization` `true` | `mstest.parallelism.enabled: false` |
| `TestTimeout` | `mstest.timeout.test` |
| `AssemblyInitializeTimeout`, `AssemblyCleanupTimeout`, `ClassInitializeTimeout`, `ClassCleanupTimeout`, `TestInitializeTimeout`, `TestCleanupTimeout`, `GlobalTestInitializeTimeout`, `GlobalTestCleanupTimeout` | `mstest.timeout.assemblyInitialize`, `.assemblyCleanup`, `.classInitialize`, `.classCleanup`, `.testInitialize`, `.testCleanup`, `.globalTestInitialize`, `.globalTestCleanup` |
| `CooperativeCancellationTimeout` | `mstest.timeout.useCooperativeCancellation` |
| `CaptureTraceOutput` | `mstest.output.captureTrace` |
| `MapInconclusiveToFailed`, `MapNotRunnableToFailed`, `TreatDiscoveryWarningsAsErrors`, `ConsiderEmptyDataSourceAsInconclusive`, `OrderTestsByNameInClass`, `RandomizeTestOrder`, `RandomTestOrderSeed`, `CaptureAssertionFailureDiagnostics`, `LaunchDebuggerOnAssertionFailure` | `mstest.execution.<camelCaseName>` |
| `DeploymentEnabled` | `mstest.deployment.enabled` |
| `DeployTestSourceDependencies`, `DeleteDeploymentDirectoryAfterTestRunIsComplete` | `mstest.deployment.<camelCaseName>` |
| `AssemblyResolution/Directory@path,@includeSubDirectories` | `mstest.assemblyResolution: [ { "path": "...", "includeSubDirectories": true } ]` |
| `RunConfiguration/ExecutionThreadApartmentState` | `mstest.execution.executionApartmentState` (`"STA"`/`"MTA"`) |
| `RunConfiguration/DisableAppDomain` | `mstest.execution.disableAppDomain` |
| `ConsiderFixturesAsSpecialTests`, `EnableBaseClassTestMethodsFromOtherAssemblies`, `ClassCleanupLifecycle`, `ForcedLegacyMode`, `SettingsFile` | Removed in MSTest v4: drop and report. On MSTest 3.x, check that version's docs before mapping. |

Timeouts are positive milliseconds; `0` is rejected. Omit the key for "no timeout".

**Other framework sections**:

| Framework | Rule |
|---|---|
| xUnit.net v3 | On 3.0+, translate only entries documented for the installed version's `xUnit` testconfig section (for example `Culture` -> `xUnit.culture`). Below 3.0, use native `xunit.runner.json` for supported settings or upgrade before adding an `xUnit` section. On any version, keep or move a setting to `xunit.runner.json` only if the actual runner honors it; otherwise report that there is no verified equivalent. xUnit v3 on MTP rejects `--settings`, so remove that argument from MTP invocations. |
| NUnit | NUnit has **no** testconfig.json section; an `NUnit` object is ignored. Keep the `<NUnit>` section (for example `Where`, `NumberOfTestWorkers`, `DefaultTimeout`) in a trimmed `.runsettings` still passed with `--settings`, or replace each entry with an equivalent you can prove (attribute, `filter` option). Never delete it outright. |
| xUnit.net v2 via YTest.MTP.XUnit2 | Keep `xunit.runner.json`; there is no `xUnit` testconfig section for v2. |

Do not copy xUnit `ParallelizeAssembly`, `AppDomain`, or `ShadowCopy` to `testconfig.json`.
`ParallelizeAssembly` is runner-level, not a substitute for in-assembly collection parallelism;
`AppDomain` and `ShadowCopy` are legacy settings that do not apply to xUnit v3 tests.
Compare the [testconfig.json keys](https://xunit.net/docs/config-testconfig-json) with the
[native runner keys](https://xunit.net/docs/config-xunit-runner-json) for the installed version.

**Platform-level entries**:

| runsettings | Destination |
|---|---|
| `TestRunParameters/Parameter` | `commandLineOptions."test-parameter": ["name=value", ...]` (MSTest, NUnit) |
| `RunConfiguration/EnvironmentVariables` | `environmentVariables: { "NAME": "value" }` |
| `RunConfiguration/ResultsDirectory` | `platformOptions.resultDirectory`. Runsettings resolved it from the runsettings file's folder; testconfig resolves it from the working directory. Rebase relative paths. |
| `RunConfiguration/TestCaseFilter` | MSTest, NUnit, YTest.MTP.XUnit2: `commandLineOptions.filter` (same syntax). xUnit v3 rejects `filter`: translate to `"filter-class"`, `"filter-method"`, `"filter-trait"`, etc. (see `migrate-vstest-to-mtp` "Filter migration") |
| `RunConfiguration/TestSessionTimeout` | `commandLineOptions.timeout` with a unit suffix: `60000` -> `"60s"`. Omit if `0`. |
| `LoggerRunSettings` trx (`LogFileName`) | `commandLineOptions."report-trx": true` (+ `"report-trx-filename"`); needs `Microsoft.Testing.Extensions.TrxReport` |
| `DataCollector` "Code Coverage" (`Format`) | `"coverage": true`, `"coverage-output-format"`; needs `Microsoft.Testing.Extensions.CodeCoverage`. Move include/exclude `Configuration` to a coverage settings file passed with `"coverage-settings"`. |
| `DataCollector` blame hang (`TestTimeout`, `HangDumpType`) | `"hangdump": true`, `"hangdump-timeout"`, `"hangdump-type"`; needs `Microsoft.Testing.Extensions.HangDump` |
| `DataCollector` blame crash | `"crashdump": true`; needs `Microsoft.Testing.Extensions.CrashDump` |
| `MaxCpuCount` | No equivalent: MSBuild `-m` / `dotnet test --max-parallel-test-modules`. Report. |
| `TargetPlatform`, `TargetFrameworkVersion` | Project's `RuntimeIdentifier` / `TargetFramework`. Report. |
| `TreatNoTestsAsError` | MTP default (exit code 8). Drop. |
| `TestAdaptersPaths`, `TreatTestAdapterErrorsAsWarnings`, `DotnetHostPath` | No MTP equivalent. Report. |

`commandLineOptions` keys omit `--`; use `true` for switches, a string or number for one argument,
and an array for repeated arguments. MTP validates them like CLI arguments, so an option whose
package is not referenced fails the run. The MSTest metapackage already brings TrxReport and
CodeCoverage; HangDump and CrashDump must be added. If `TestRunParameters` values are secrets
injected at CI time, keep them on the CI command line rather than in a committed file.

### Step 4: Place the file so MTP actually loads it

- Per project: `testconfig.json` in the **project directory**. The build copies it as
  `<AssemblyName>.testconfig.json` next to the test executable. A `testconfig.json` at the repo
  root or solution folder is **not** discovered.
- Shared across projects: keep one file and add
  `--config-file $(MSBuildThisFileDirectory)testconfig.json` to `TestingPlatformCommandLineArguments`
  in `Directory.Build.props`. `--config-file` replaces (does not merge with) any per-project file.

### Step 5: Remove the old wiring, then verify

1. Remove `--settings` / `RunSettingsFilePath` / CI `runSettingsFile` references and the
   `.runsettings` file only for consumers that no longer need them. Keep any active runsettings
   retained in Step 3, or still used by a VSTest invocation. For MSTest, a runsettings with an
   `<MSTest>` section **plus** a testconfig.json with an `mstest` section throws
   `Both '.runsettings' and '.testconfig.json' files have been detected`. Once an `mstest` section
   exists, every MSTest runsettings value, including `RunConfiguration/DisableParallelization`, is
   ignored, so finish the translation before deleting.
2. `dotnet build`, then confirm `<AssemblyName>.testconfig.json` exists in the output folder (or
   that `--config-file` is on the command line) if you added or updated a testconfig. If you use
   `xunit.runner.json`, confirm the selected runner configuration is in the output folder.
3. `dotnet test`: same pass/fail/skip counts as before the migration, and expected artifacts
   (TRX, coverage) exist. A failing test that reads a parameter, environment variable, or culture
   means a setting was lost: fix the configuration, never the test.

## Output

End with a table that accounts for **every** runsettings entry:

| runsettings entry | Now lives in | Note |
|---|---|---|

Then list the build/test commands you ran and their real results. If a command failed or could
not run, say so; do not claim the migration is verified.

## Common Pitfalls

| Pitfall | Fix |
|---|---|
| `"workers"`/`"scope"` set but parallelism never starts | On MSTest 3.9+, add `"enabled": true`; on 3.7/3.8, keep the XML or upgrade |
| `DisableParallelization` dropped; `[assembly: Parallelize]` now runs tests concurrently | On MSTest 3.9+, use `mstest.parallelism.enabled: false`; on 3.7/3.8, keep the XML or upgrade |
| Root-level testconfig.json "does nothing" | Move it into the project folder, or pass it with `--config-file` |
| Settings appear accepted but have no effect | A guessed key; check it against the tables |
| NUnit filter or workers lost after deleting the runsettings | Keep a trimmed NUnit-only runsettings |
| TRX/coverage/dump option fails as unknown | Reference the extension package |
