# Test Trait Tagging

Classify existing tests with standard traits. Apply tags only in edit mode.

> **Language-specific guidance**: Read [tagging-language-matrix.md](tagging-language-matrix.md) for each framework's tag syntax and `auto-edit` / `report-only` / `convention-based` capability. It is the single source of truth for syntax; this file never depends on another skill's files.

## When Not to Use

- Writing new tests from scratch (use `test-authoring`)
- Running or filtering tests as the primary task (use the repository's test command; use `dotnet-test-runner` for non-obvious .NET command or filter selection)
- Migrating between test frameworks
- General quality, smell, flakiness, or assertion audits, or curated per-test grading (use `test-review`)
- Diagnostic .NET executed line/branch/Cobertura interpretation, project-wide CRAP risk, or CRAP for a named method, class, or file (use `dotnet-test-runner`); raw coverage collection (use `dotnet-test-runner` for .NET, native tooling otherwise)
- Behavioral gaps where a test would survive broken production logic (use `test-review` for static analysis; [test-gap-verify.md](test-gap-verify.md) when executing verification is requested)

## Inputs

| Input | Required | Description |
|-------|----------|-------------|
| Test project or files | No | Path to the test project, folder, or specific test files. Discover from the current workspace when omitted. |
| Scope | No | Infer from the verb: `audit`/`classify`/`report` is always read-only; `tag`/`apply` edits per the framework's capability (Step 4); `both` applies only when both are requested. If ambiguous, default to `audit` to avoid unrequested edits. |
| Framework | No | Auto-detected. Override when detection fails. |

## Trait Taxonomy

Use exactly these trait names and values. Do not invent new trait values outside this table.

| Trait Value | Meaning | Heuristics |
|-------------|---------|------------|
| `positive` | Verifies expected behavior under normal/valid conditions | Asserts success, valid output, expected state, no exceptions for valid input |
| `negative` | Verifies correct handling of invalid input or errors | Asserts exceptions, error codes, validation failures, rejects bad input |
| `boundary` | Tests limits, thresholds, empty/null/None/nil inputs, min/max values | Operates on `0`, `-1`, `int.MaxValue` / `sys.maxsize` / `Number.MAX_SAFE_INTEGER` / `math.MaxInt64` / `i32::MAX`, empty string, null/None/nil/undefined, empty collection, boundary of valid range |
| `critical-path` | Core workflow that must never break; breakage blocks users | Tests the primary success scenario of a key public API or user-facing feature |
| `smoke` | Quick sanity check that the system is operational | Fast, no complex setup, verifies basic wiring (e.g., service resolves, endpoint returns 200) |
| `regression` | Reproduces a specific previously-reported bug | References a bug ID, issue number, or describes a fix in its name or comments |
| `integration` | Crosses process, network, or persistence boundaries | Uses real database, HTTP client, file system, external service, or multi-component setup |
| `end-to-end` | Full user workflow spanning the entire application stack | Exercises a complete scenario from entry point to final result, distinct from single-boundary `integration` |
| `performance` | Validates timing, throughput, or resource consumption | Asserts on elapsed time, memory, allocations, or uses benchmark harness (BenchmarkDotNet, pytest-benchmark, benchmark.js, JMH, `go test -bench`, criterion.rs, XCTMetric, kotlinx-benchmark, Google Benchmark) |
| `security` | Verifies authentication, authorization, input sanitization, or secrets handling | Tests for SQL injection, XSS, CSRF, unauthorized access, token validation, permission checks |
| `concurrency` | Validates thread safety, parallelism, or async correctness | Uses `Task.WhenAll` / `Parallel.ForEach` / `SemaphoreSlim` (.NET); `asyncio.gather` / `threading.Lock` / `multiprocessing` (Python); `Promise.all` / worker threads (JS/TS); `CompletableFuture` / `ExecutorService` / `synchronized` (Java); `go func` / `sync.WaitGroup` / `sync.Mutex` / `chan` (Go); `Mutex` / `Thread.new` (Ruby); `tokio::spawn` / `Arc<Mutex<_>>` / `crossbeam` (Rust); `DispatchQueue` / `actor` (Swift); `coroutineScope` / `Mutex` (Kotlin); `Start-Job` / `RunspacePool` (PowerShell); `std::thread` / `std::mutex` (C++); reproduces race conditions |
| `resilience` | Tests retry logic, timeouts, circuit breakers, or graceful degradation | Asserts behavior under transient failures, network drops, or service unavailability (e.g., Polly, tenacity, p-retry, resilience4j, hystrix, opossum, retry-go) |
| `destructive` | Mutates shared or external state that is hard to roll back | Deletes records, drops resources, modifies global config -- useful for CI isolation decisions |
| `configuration` | Verifies settings loading, defaults, environment behavior | Tests missing config keys, invalid values, environment variable fallbacks, options validation |
| `flaky` | Known to intermittently fail (meta-tag for test health tracking) | Mark tests the team knows are unreliable; used to quarantine or prioritize stabilization |

A single test may have **multiple traits** (e.g., both `negative` and `boundary`). Every confidently classified test receives at least `positive` or `negative`. In edit mode, preserve existing traits: a confidently classified test carrying only `boundary` keeps it and gets `positive` or `negative` added.

## Workflow

### Step 1: Detect the language, framework, and tagging capability

Resolve the requested test scope from the current workspace before asking for a
path. The skill context's `Base directory` contains these instructions, not the
user's repository. Always inspect the current working directory before claiming
that repository files are unavailable. If the prompt's relative path is absent,
search the workspace for the named project/file and retry the exact result.

A reader path-normalization or transport failure is confirmed only when both
hold: a workspace glob/search proves the canonical in-workspace file exists, and
the structured file-read tool returns an I/O, path-encoding, or missing-path
error for that same path. A permission, content-exclusion, or policy denial
never qualifies. Only then use a shell text reader (`sed`/`cat` on Unix,
`Get-Content` on PowerShell), after verifying the canonical path remains inside
the current workspace. Stop on content-exclusion, permission/policy,
workspace-boundary, or unknown read failures. Never ask the user for a path or
file contents after a workspace search found a readable target.

For an `auto-edit` framework, a failed patch/editor call is not a stopping
condition only when it is a confirmed tool availability, transport, or
path-normalization failure: an I/O, path-encoding, or missing-path error on a
file the workspace search proved exists. Do not bypass stale-context,
concurrent-change, permission/policy, or path-boundary errors. Before a shell
fallback, resolve the canonical path inside the current workspace, freshly read
the file, and use an anchored transformation that aborts unless the expected old
text and exact match count are unchanged. Then re-open the complete file,
inspect the diff, and run Step 6 validation. Do not report proposed attributes
as completion when the user asked to apply them.

Identify the language and framework, then record its capability from
[tagging-language-matrix.md](tagging-language-matrix.md) and resolve the
requested mode from Inputs before classifying tests.

### Step 2: Scan existing traits

Use the framework row in the matrix to identify and record existing traits so
you do not duplicate them.

### Step 3: Classify each test method

Build one canonical inventory containing each discovered test exactly once.
Record each test's identifier and either its classification and traits or its
manual-review status. Use the same inventory for source edits, per-test
reporting, totals, and distribution counts. Do not hand-count a separate
denominator. Before reporting, reconcile the reported total with the number of
inventory rows and check each trait count against the number of rows classified
with that trait.

For each test method, including methods that already carry some traits, apply
the taxonomy to find every standard trait it supports. Treat names such as
`Invalid`, `Throws`, or `_returns_error` as clues, not conclusions. Read the
setup, inputs, and assertions: a success assertion is `positive`; a rejection
or error assertion is `negative`. Check skip/ignore comments for known
flakiness rather than treating every skipped test as `flaky`.

For a requested distribution or coverage-shape audit, use available production
code to map each test to the exact outcome it exercises before summarizing.
Call out duplicated boundary coverage and whether the test inventory represents
both sides of named thresholds and the observable collaborator outcomes on
business-critical paths. Keep these as concise distribution observations, not
new trait values. Do not perform mutation reasoning, prescribe new tests, or
expand into the behavioral-gap audit owned by `test-review` (static) or
[test-gap-verify.md](test-gap-verify.md) (executing).

### Step 4: Apply trait attributes (or report only)

Resolve the mode, then the framework's capability from the matrix:

- **Read-only** (`audit`, `classify`, `report`, or ambiguous intent): always emit
  the classification report and summary without modifying any file, whatever
  the capability.
- **Edit mode** (`tag`, `apply`, or explicitly requested `both`): follow the
  capability branch below. Add missing standard traits only to confidently
  classified tests and never remove or rewrite an existing trait.

**`auto-edit` frameworks:** edit automatically with the matrix's per-test
syntax. Place trait attributes adjacent to the existing test attribute where
applicable. Do not substitute a class-level category for per-test
classification.

**`convention-based` frameworks** (e.g., Go `//go:build integration`,
`*_integration_test.go`, GoogleTest `INTEGRATION_*` prefix): edit only after the
user explicitly confirms the project's convention. Without that confirmation,
treat the framework as `report-only`. Apply only traits the confirmed
convention can express; still report all confidently classified traits.

**`report-only` frameworks** (unittest, plain Jest/Vitest/Mocha, Go standard
`testing` and Rust without a confirmed convention, plain XCTest, plain
GoogleTest): never edit source or project/test-plan files (including
`.xctestplan`), even when asked to `tag` or `apply`. Emit only the
classification report.
Recommend a project-wide convention only when the user asks how to persist or
filter those tags; an analysis-only request should report and stop.

### Step 5: Generate trait summary

After tagging, produce a summary table. Include only traits with a non-zero
count unless the user asks for the full taxonomy; zero-filled rows obscure the
suite's actual shape. For a small report-only suite, keep the per-test mapping
and non-zero distribution together rather than expanding into a dashboard.

```
## Trait Distribution

| Trait         | Count | % of Total |
|---------------|-------|------------|
| positive      |    50 |      64.1% |
| negative      |    28 |      35.9% |
| boundary      |     8 |      10.3% |
| critical-path |    12 |      15.4% |
| **Total tests** | **78** | -- |

Note: Percentages exceed 100% because tests can have multiple traits.
```

Include observations such as:
- Ratio of positive to negative tests
- Whether critical-path tests exist for key public APIs

Map each confidently classified test to its tags. List uncertain tests only in
a separate **Manual review** section. Include them in the total test count,
but not in the tag mapping or trait counts.

`boundary` and every other specialized trait are additive. A boundary success
case still counts as `positive`; a rejected boundary still counts as `negative`.
Derive the positive/negative distribution after applying this rule.

### Step 6: Verify edits before reporting

After `auto-edit` (or confirmed `convention-based`) changes, run the narrowest
command that compiles the edited attributes and, where possible, confirms test
discovery. This is required even when the user asks only to add tags:
syntactically plausible attributes are not a completed edit.

Prefer a discovery-only command (`--list-tests`, `--collect-only`, etc.) when
the framework supports one. Otherwise, accept clean test compilation and
report it as compilation only, not runner discovery.

| Framework | Minimum verification |
|---|---|
| .NET | For SDK-style projects using VSTest, run `dotnet build <test-project>`, then `dotnet test <test-project> --list-tests --no-build`. For other project systems or Microsoft.Testing.Platform, use the repository's discovery-only command if known; load `dotnet-test-runner` only if command selection is unclear. Do not execute the suite unless asked. |
| pytest | `pytest --collect-only` through the repository's configured pytest command |
| JUnit/TestNG | No discovery-only switch: `mvn test-compile` / `gradle testClasses` (compilation verified, not discovery) |
| Other edited frameworks | Prefer the repository's discovery-only command; otherwise its narrowest compile command, reported as compilation only |

If an edit or patch application was uncertain, re-open the complete edited file
before verification and reconcile every inventory row with the actual
attribute next to that test. Do not report success from a partial diff or from
the intended patch. If verification fails, report the exact command and error;
never publish a successful distribution handoff for uncompiled edits.

## Validation

- [ ] Every confidently classified test method has at least `positive` or `negative` in the inventory, and any uncertain test is listed for manual review only (never written as a tentative tag). After edits, verify the tags actually applied.
- [ ] The total equals the per-test inventory count, and displayed trait counts were derived from that inventory
- [ ] No invented trait values outside the taxonomy table
- [ ] Existing trait attributes were preserved, not removed or duplicated
- [ ] The trait summary table was generated
- [ ] After edits, the project still compiles; test discovery was confirmed where the framework has a discovery-only command, otherwise the report says only compilation was verified. Cite successful validation commands and the discovered count when available.
- [ ] In `audit`/`classify`/`report` mode and for `report-only` frameworks, no source or project/test-plan files were modified
- [ ] For `convention-based` frameworks, edits were applied ONLY after the user explicitly confirmed the convention

## Common Pitfalls

| Pitfall | Solution |
|---------|----------|
| Inventing tag prefixes for convention-based frameworks | Confirm the project's existing convention before adopting one — don't guess between `_integration_test.go`, `//go:build integration`, or `IntegrationTest` prefix |
