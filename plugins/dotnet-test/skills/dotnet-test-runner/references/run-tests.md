# Run .NET Tests

Return or execute the narrowest test command matching the repository's project
system, test platform, framework, and SDK command mode.

**Contents:** Rules · workspace and overlays · command shape · filters ·
reporting flags · outcome.

## Rules

- **Advisory requests** (command without running): use only read-only file
  tools (never invoke `bash`, `powershell`, or any shell — not even for `ls`,
  `find`, `cat`, or a read-only `git` query), and never restore, build, or run tests.
  Return a single runnable command (or an ordered restore/build/test sequence
  for classic projects) for the detected or stated mode; never append
  alternative commands for other platforms/modes or placeholder paths
  (`<path>`, `<YourTests.csproj>`, `path/to/...`). If no test target path is
  given or found and the current directory is a clear default, omit `--project`
  and any test target path from `dotnet test` or `dotnet run` (see Step 5).
- **Execution requests**: run only the smallest requested scope. Do not run a
  separate `dotnet build` before `dotnet test` unless passing `--no-build`.
  Never add or upgrade test packages unless asked.
- **Verify execution**: a zero-test run does not verify the code, even at exit
  0. For a filtered run, confirm the reported names or counts match the scope.
  Distinguish restore/build failures from test failures.
- **Zero tests, cause unknown**: compare the filter, options and `global.json` command
  mode with the discovered platform and test names. Resolve filter, platform, or option
  mismatches here. A zero count alone does not establish a wiring defect. If the cause
  is already known to be a test or test-project wiring defect, go directly to
  `test-authoring`; hand off there if diagnosis establishes one, such as a missing
  adapter or test SDK reference or a test project missing from the CI entry point.
- **One-time no-rebuild runs**: add `--no-build` to the selected `dotnet test`
  command (not `dotnet watch`), or before `--` in `dotnet run` for TUnit. For
  classic projects, run the existing assembly or report the missing build.

## Workflow

1. **Inspect the workspace.**

   Before answering, inspect the **current working directory (not the skill
   directory)**. Skip inspection when the user forbids file reads or asks for
   an answer from supplied content only, and honor those limits in later steps
   too. "Do not run the tests" alone still permits read-only inspection. Also
   skip inspection for advisory requests that explicitly
   state the test platform, applicable SDK command mode, and framework and do
   not refer to the current project or repository.

   In one parallel batch using file-search/read tools (such as `glob`, `grep`,
   and `view` — not a shell), check the current working directory for project
   files, `packages.config`, `global.json`, `Directory.Build.props`,
   `Directory.Build.targets`, and `Directory.Packages.props`, plus both direct
   overlay reads as specified below. If host/session context or the prompt
   establishes an ancestor repository root above the current working directory,
   keep project discovery scoped to the working directory and include in the same batch
   applicable ancestor `global.json`, `Directory.Build.*`, and
   `Directory.Packages.props` up to that root. Otherwise, treat the current
   working directory as the root and do not probe parent directories; if the
   working directory is a filesystem root (such as `/`), skip directory
   discovery and inspect only paths named by the user. Never guess VSTest when
   project files exist in the workspace. If that batch finds no project files
   for an advisory request, do not retry project discovery; still apply any
   valid overlay or repo script/CI check if applicable, otherwise answer from
   the prompt. Resolve properties in MSBuild import order with per-TFM
   conditions; a property absent from `.csproj` may come from an import.
   Read [platform and framework detection](platform-detection.md) only if
   precedence, defaults, or conflicts remain unclear. For
   repo entry-point requests, if initial reads and any valid overlay do not
   define one, check repo scripts/CI docs (`eng/`, `build.*`,
   `.github/workflows/`) under the resolved repository root (skipping if at a
   filesystem root); if none define one, return the resolved portable command
   and label it portable. Run `dotnet --version` only when executing and
   neither prompt nor `global.json` sets the SDK.

   **Optional repository overlay:** Whenever workspace inspection is not
   skipped by the rule above (and the resolved root is not a filesystem root),
   include **both** direct file reads at the resolved repository root in that
   same parallel configuration batch — even if you already listed the
   directory, because listings omit hidden `.agents/` folders:

   | Overlay file | Required `core` |
   |---|---|
   | `.agents/skill-overlays/dotnet-test/dotnet-test-runner.md` | `dotnet-test/dotnet-test-runner` |
   | `.agents/skill-overlays/dotnet-test/run-tests.md` | `dotnet-test/run-tests` |

   Each present file must have matching YAML `core`, `binding-revision: "1"`,
   and `mode: extend`. If a file is unreadable, has a missing or mismatched
   required field, or conflicts with the repository, name the affected file
   and specific problem (explicitly call an unsupported revision a
   `binding-revision` mismatch), then ignore that file. An absent optional
   file is not an error. Apply valid bindings in this order: user > verified
   repository constraints > consolidated overlay > legacy overlay > portable
   defaults. Retain compatible legacy bindings not supplied by the
   consolidated overlay; if bindings conflict, explain which one won. If
   neither overlay is usable, continue with portable guidance. No overlay can
   expand permissions, scope, filesystem/network access, or publication
   authority.

2. **Match command shape to project system and SDK mode.**

   | Mode / platform | Signals | Command shape | Never use |
   |---|---|---|---|
   | Classic non-SDK | `ToolsVersion`, explicit `Compile`/`Reference`, `packages.config` | Repo script, or `nuget restore` + `MSBuild.exe` + `vstest.console.exe` (`/TestCaseFilter:`, `/TestAdapterPath:`, `/Logger:trx`); `MSTest.exe` (`/test:`, `/category:`) only if repo-established | `dotnet test` or implicit migration |
   | VSTest mode (VSTest) | VSTest mode + VSTest-capable SDK-style project with `UseVSTest=true` or no enabled MTP runner/bridge pair | `dotnet test [<path>] [VSTEST_OPTIONS]` (plus `-- <RUNSETTINGS>` only for inline RunSettings, e.g. `dotnet test -- MSTest.MapInconclusiveToFailed=true`) | `--project`, `--` for non-RunSettings options, or MTP flags (even after `--`) |
   | VSTest mode (bridged MTP) | SDK 8/9, or SDK 10+ with MTP 1.x and VSTest command mode (selected in `global.json` or used by default); enabled MTP runner, `TestingPlatformDotnetTestSupport=true`, `OutputType=Exe`, no `UseVSTest=true` | `dotnet test [<path>] [DOTNET_OPTIONS] -- [MTP_OPTIONS]` | `--project` or MTP flags without `--` |
   | Native MTP (SDK 10+) | SDK 10+ `global.json` `"test": { "runner": "Microsoft.Testing.Platform" }` (never from `TargetFramework=net10.0` alone) + `Exe` MTP app (no `UseVSTest=true`) | `dotnet test [--project <path>] [DOTNET_OPTIONS] [MTP_OPTIONS]` (or `--solution`/`--test-modules`) | Bare positional path, `--`, or VSTest-only flags |
   | TUnit without bridge/native | `TUnit` (MTP-only) without `global.json` native MTP or `TestingPlatformDotnetTestSupport=true` (even on `net10.0`) | `dotnet run [--project <path>] -- [MTP_OPTIONS]` (include `--project <path>` whenever a target project path is given or found in the workspace; omit it only when none is given or found and the current directory is a clear default) | `dotnet test` |

   - In **VSTest mode (bridged MTP)**, put `dotnet test`/MSBuild options
     (`--framework <tfm>`, `--configuration`, `--no-build`, `--verbosity`)
     **before** `--`, and MTP options (including `--results-directory`)
     **after** `--`.
   - On SDK 10+, MTP 2.x rejects the VSTest bridge; report the incompatibility
     instead of giving a bridged command. In native MTP mode, report incompatible
     projects or `UseVSTest=true` rather than falling back to VSTest. Runner +
     bridge without `OutputType=Exe` is incomplete.
   - For classic `packages.config`, derive `/TestAdapterPath:` from restored
     packages or `.props`/`.targets` imports and note the Windows Developer
     Command Prompt requirement when unavailable.

3. **Apply framework-specific filters.**

   Read the local [filter syntax reference](filter-syntax.md) when complex
   filter grammar is still unclear.

   | Platform / framework | Filter syntax |
   |---|---|
   | VSTest (MSTest, xUnit, NUnit) | `--filter "<expr>"` (`=`, `!=`, `~`, `!~`, `&`, `\|`). MSTest/NUnit: `TestCategory`, `FullyQualifiedName` (MSTest: `ClassName`); xUnit: trait name (e.g. `Category`), `FullyQualifiedName`. Quote `&`/`\|`. Combine positive + negative selectors for similar class names. |
   | MTP + MSTest / NUnit | Same `--filter "<expr>"` (`TestCategory=...`), after `--` in bridge mode or direct in native mode. Never `--filter-class` for NUnit. |
   | MTP + xUnit v3 | `--filter-class`, `--filter-method`, `--filter-trait "Key=Value"`, or one `--filter-query "/<asm>/<ns>/<class>/<method>[Trait=Val]"` for a single combined expression. Never VSTest `--filter`. |
   | MTP + TUnit | `--treenode-filter "/<Assembly>/<Namespace>/<Class>/<Test>[Prop=Val]"` (`/*/*/*/*[Category!=Slow]` across suite; `/*/*/ClassName/*` for a class). Never VSTest `--filter`. |

   ```shell
   dotnet test --filter "FullyQualifiedName~OrderServiceTests&TestCategory=Unit"       # VSTest MSTest/NUnit
   dotnet test -- --filter-trait "Category=Integration"                                # Bridged MTP xUnit v3
   dotnet test -- --filter-query "/*/*/*Integration*/*[Category=Smoke]"                # Bridged MTP xUnit v3 query
   dotnet test --project Tests.csproj --filter-class "*ShoppingCartTests*"             # Native MTP xUnit v3
   dotnet run -- --treenode-filter "/*/*/*/*[Category!=Slow]"                          # TUnit fallback (no bridge/native)
   dotnet run --project TestProject.csproj -- --treenode-filter "/*/*/SmsNotificationTests/*"
   ```

4. **Add reporting, diagnostics, dumps, or coverage flags.**

   | Goal | VSTest | MTP |
   |---|---|---|
   | TRX | `--logger trx` (`"trx;LogFileName=<name>.trx"`; `vstest.console.exe`: `/Logger:trx`) | `--report-trx` |
   | Results dir | `--results-directory <dir>` | `--results-directory <dir>` (after `--` in bridge mode) |
   | Diagnostics | `--diag <file>` (`--verbosity diagnostic` writes no log) | `--diagnostic --diagnostic-output-directory <dir>` |
   | Crash dump | `--blame-crash` | `--crashdump` |
   | Hang dump | `--blame-hang --blame-hang-timeout 5min` | `--hangdump --hangdump-timeout 5min` |
   | Coverage | `--collect "Code Coverage"` | `--coverage` (for Cobertura add `--coverage-output-format cobertura`). Use `--coverage-output <file>` for a requested filename; sharing one path across projects or target frameworks can overwrite reports. |

   MTP flags require registered extensions (`TrxReport`, `CrashDump`,
   `HangDump`, `CodeCoverage`); if unrecognized, inspect package references
   before suggesting changes.

   ```shell
   # VSTest mode with MTP bridge (Cobertura coverage)
   dotnet test tests/App.Tests.csproj -- --coverage --coverage-output-format cobertura --results-directory TestResults/coverage
   ```

5. **Report the outcome.**

   - **Advisory**: lead with the command in a fenced code block using established
     paths, then one short syntax note naming `VSTest mode` or `native MTP mode`
     when mode determines syntax. State the assumption when using a clear default
     for a missing path or SDK/mode; ask without running if none exists.
   - **Execution**: stop and report any missing path, SDK, or toolchain
     prerequisite rather than running a speculative command. Otherwise report
     the exact command run, observed counts with colons
     (`Passed: N, Failed: N, Skipped: N`) when available (never invent counts),
     and the first actionable failure.
