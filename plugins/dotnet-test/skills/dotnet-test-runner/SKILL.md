---
name: dotnet-test-runner
description: >-
  Stay dormant for routine reproduction or verification during application fixes: use the usual repo command or `dotnet test`, even when choosing your own filter. USE FOR exact .NET test commands, subsets or flags when running tests or choosing a command is the task, or when the invocation is non-obvious (MSTest/xUnit/NUnit/TUnit filters, --filter-query, --treenode-filter, TFM, traits, TRX, dumps). Also use for repository test overlays/entry points, platform detection and runner-specific help (classic non-SDK, bridged vs native MTP, "VSTest or MTP?", filter/platform/option mismatches, unexplained zero tests), explicit MTP console hot reload, .NET coverage collection or analysis (Cobertura, coverage plateaus, target arithmetic), and CRAP scores. DO NOT USE for writing/editing tests or repairing established test or test-project wiring defects (test-authoring), read-only reviews (test-review), IDE/Test Explorer auto-rerun, or framework migration.
license: MIT
metadata:
  portability: portable
  binding: optional-overlay
  binding-revision: "1"
---

# .NET Test Runner

Select the smallest repository-compatible test command, identify the actual
runner, set up an MTP console loop, or explain what measured coverage proves.

## Route by intent

Read only the reference files whose conditions match the request. Read
independently applicable files in parallel (for example, command selection and
complex filter syntax); do not load unrelated references or invoke them as skills.

| Intent | Reference(s) to read |
|---|---|
| Select or execute a non-obvious command, collect coverage without analysis, or diagnose a filter, platform, or option mismatch or an unexplained zero-test run | [references/run-tests.md](references/run-tests.md) |
| Identify platform, framework, or project system; resolve runner/import precedence if unclear | [references/platform-detection.md](references/platform-detection.md) |
| Explicitly identify `dotnet test` command mode or fill a `dotnet test mode:` label | Also [references/command-mode.md](references/command-mode.md) |
| Create or translate a filter when framework, platform, and command mode are known | [references/filter-syntax.md](references/filter-syntax.md) |
| Set up, launch, or recover an explicit MTP console hot-reload loop | [references/mtp-hot-reload.md](references/mtp-hot-reload.md) and [references/platform-detection.md](references/platform-detection.md) |
| Interpret .NET coverage, reconcile target/plateau arithmetic, or rank project-wide risk | [references/coverage-analysis.md](references/coverage-analysis.md) |
| Compute CRAP or assess coverage-backed risk for a named method, class, or file | [references/crap-score.md](references/crap-score.md) |
| Analyze project-wide coverage with no usable evidence and collection is in scope | [references/coverage-setup-discovery.md](references/coverage-setup-discovery.md); if collecting, [references/run-tests.md](references/run-tests.md) |
| Compute explicit project-wide CRAP or rank complexity-weighted hotspots | Also [references/coverage-guidelines.md](references/coverage-guidelines.md) |
| Save a full Markdown report, or generate HTML/CSV | After answering directly, [references/coverage-output-format.md](references/coverage-output-format.md) for Markdown; [references/coverage-report-generation.md](references/coverage-report-generation.md) for HTML/CSV |

## Workflow

1. **Check scope.** Start routine reproduction and verification with the usual
   repo command or `dotnet test`, without this workflow. Use this skill for
   unexplained zero tests or a filter, platform, or option mismatch. If the
   cause is already known to be a test or test-project wiring defect, such as
   a project missing from the CI entry point, go directly to `test-authoring`.
   If diagnosis here establishes such a defect, hand it off to `test-authoring`.
   For writing tests, including tests to raise coverage, use
   `test-authoring`. For read-only test review use
   `test-review`; for trait tagging, red-green proof, or mutation
   verification use `test-evidence`. Never rewrite test or production
   source or migrate frameworks here.
2. **Respect the request's evidence boundary.** For advisory work or analysis
   of supplied data, use supplied facts and permitted file tools, not shell
   execution (not even a read-only probe). Do not rediscover or rerun to replace
   usable supplied data. For command selection, when inspecting the workspace,
   include the two exact direct overlay reads in the single parallel
   configuration batch described in [references/run-tests.md](references/run-tests.md).
3. **Apply the selected workflow.** Separate the platform that actually
   executes tests from the `global.json` command mode that controls CLI syntax.
   For CRAP, never estimate coverage or treat an absent method as uncovered;
   use measured per-method coverage or report that the score is unavailable.
4. **Report only what the evidence supports.** Lead with the command, verdict,
   or coverage answer. For execution, report the exact command, actual exit
   code, observed test counts, and first actionable failure when applicable.
   A zero-test run is not verification even at exit 0.

When reporting both axes, keep them distinct (example: a working MSTest bridge):

```text
dotnet test mode: VSTest
Platform: MTP
Framework: MSTest
```

For project-wide risk when shell execution is in scope, run the bundled
[scripts/Compute-CrapScores.ps1](scripts/Compute-CrapScores.ps1) to rank risk and
[scripts/Extract-MethodCoverage.ps1](scripts/Extract-MethodCoverage.ps1) to find
below-threshold methods, using the invocation in the risk guidelines. Both
load [scripts/CoverageData.ps1](scripts/CoverageData.ps1); do not run it directly.
