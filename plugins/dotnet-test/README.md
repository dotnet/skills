# dotnet-test

Run .NET tests, write or repair tests, review their quality, prove that they
catch the behavior a change addresses, or remove production testability
obstacles. The authoring, review, and evidence workflows support .NET and
common Python, TypeScript/JavaScript, Java, Go, Ruby, Rust, Swift, Kotlin,
PowerShell, and C++ test frameworks.

For framework and runner migrations (for example xUnit → MSTest or VSTest →
Microsoft.Testing.Platform), install the separate
[`dotnet-test-migration`](../dotnet-test-migration/) plugin.

## Skills

Each skill is an entry point. Its `SKILL.md` selects a workflow and points to
the bundled `references/` files to read for that request.

| Skill | When to use it | Bundled guidance and tools |
|---|---|---|
| [`dotnet-test-runner`](skills/dotnet-test-runner/SKILL.md) | Identify the .NET platform/framework, select non-obvious commands or filters, use MTP hot reload, or measure coverage and CRAP risk | Separate execution, platform, command-mode, filter, hot reload, coverage, and CRAP references. The coverage helpers `Compute-CrapScores.ps1` and `Extract-MethodCoverage.ps1` share `CoverageData.ps1`. |
| [`test-authoring`](skills/test-authoring/SKILL.md) | Test your own change; generate, repair, or strengthen tests; find source without tests; or scaffold and wire a test project | Own-change testing and web/UI harnesses, general test generation and report-safe naming, version-aware MSTest authoring, and per-language guidance and examples. Static source-to-test pairing uses `Find-UntestedSources.cs` (Roslyn) or `find_untested_sources.py` (tree-sitter). |
| [`test-review`](skills/test-review/SKILL.md) | Review existing tests without edits or execution | Per-test grading, assertion quality, common anti-patterns, formal smells, static behavioral gaps, and language-specific guidance. Curated grading uses its bundled `per-test-read-only.md` when production context is available. |
| [`test-evidence`](skills/test-evidence/SKILL.md) | Assess whether tests detect an identified change, classify their traits, or verify test gaps with execution when requested | Revision-bound evidence, trait tagging and its language matrix, opt-in gap verification and a mutation catalog. Static predictions are not executed proof. |
| [`dotnet-testability`](skills/dotnet-testability/SKILL.md) | Identify hard-to-test C# dependencies or, when explicitly requested, introduce or adopt a seam | Detect ambient dependencies, generate or adopt wrappers, migrate call sites and wire production callers, or unblock one deterministic test with a minimal seam. |

Use the [own-change testing workflow](skills/test-authoring/references/test-code-changes.md)
when a C#/.NET production fix or feature needs a durable repository test.
Start with the nearest existing harness and run the narrowest covering test
when authorized. Read the
[web and UI harness guide](skills/test-authoring/references/web-and-ui-harnesses.md)
for ASP.NET Core, Blazor, gRPC, or proxy changes. Focused work does not require the
broad test-generation pipeline.

The [overlay guide](OVERLAYS.md) documents how repositories can supply local
runner commands and MSTest/scaffolding conventions, including v1.0 compatibility.

### Single-file test-value evidence

Consumers that only need revision-bound evidence can vendor the exact bytes
of [`skills/test-evidence/references/test-value-evidence.md`](skills/test-evidence/references/test-value-evidence.md).
The reference has no bundled dependencies; load it directly from your own
workflow rather than installing it as a `SKILL.md`. Record the upstream commit
or blob and SHA-256, and keep repository-specific adapters outside the vendored
file. Consumers pinned to v1.0 can continue using their pinned release's
`skills/test-value-evidence/SKILL.md`. Neither version grants permission to run
experiments or publish results.

## Agents

The GitHub Copilot `test-engineer` agent is the single user-facing entry point
for end-to-end testing work. It handles focused work inline and delegates
substantial work to internal specialists when available.

| Internal agent | Role |
|---|---|
| `test-quality-auditor` | Bounded, evidence-based test-suite assessment |
| `testability-migration` | Explicit .NET testability refactors and deterministic tests |
| `code-testing-researcher`, `code-testing-planner` | Discover conventions and scope; plan larger test implementations |
| `code-testing-implementer` | Implement and verify one phase |
| `code-testing-builder`, `code-testing-tester`, `code-testing-fixer`, `code-testing-linter` | Optional build, test, diagnosis, and formatting workers |

Codex plugin installs expose the skills, not the Copilot `.agent.md`
definitions or their handoffs. In VS Code, nested delegation is optional and
requires `"chat.subagents.allowInvocationsFromSubagents": true`; otherwise
the parent agent completes the phases inline.

## Prerequisites

- For execution, use the repository's existing framework and runtime. SDK-style
  .NET projects require the appropriate .NET SDK; classic non-SDK projects
  require their existing Windows/Visual Studio toolchain, commonly full
  MSBuild with `vstest.console.exe` or `MSTest.exe`.
- For .NET coverage and CRAP, use a compatible Cobertura report. The bundled
  coverage helpers require PowerShell 7. Use the existing classic coverage
  workflow or report the limitation; do not inject SDK-style packages into a
  classic project. For non-.NET projects, use the language's native tooling.
- For static pairing, the Roslyn helper needs a .NET SDK with file-based app
  support (the repository pins SDK 11); the polyglot helper needs Python 3.10+
  and `tree-sitter-language-pack`.
- Read-only reviews and static evidence do not require a working test runtime.
  Production seam edits require explicit authorization and must respect
  repository policy.
