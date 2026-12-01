---
name: test-code-changes
description: >-
  Use when a task changes C#/.NET production behavior (bug fix, feature,
  endpoint, page, component, CLI option) to add or extend the durable tests
  that prove it in the repository's test project, instead of curl, script, or
  temporary-project checks, and to choose the final test run. DO NOT USE for
  docs, comment, formatting, or other non-behavioral edits; tests for code the
  task did not change (code-testing); test command syntax only (run-tests); or
  read-only test reviews.
license: MIT
---

# Test Code Changes

The production change is the deliverable; tests in the repository's own test project are its proof.
Keep that durable test even when the harness is awkward. One regression test for the failing call
is rarely enough: cover each behavior the request states and each path your diff changes.

## Decide whether the change needs a durable test

| Change in this task | Durable test? |
|---|---|
| Behavior change in production code: logic, endpoint, page or component, CLI option, serialization, DI wiring, behavior-changing configuration | Yes, unless no stable observable seam exists; then say why in the handoff |
| Refactor, rename or move intended to preserve behavior | Build every project that references the changed symbols. Run existing covering tests within step 8's scope and user overrides; add a characterization test only where the touched behavior has none |
| Build or packaging property with a runtime-visible effect, such as an assembly version policy | Assert the policy (for example, which version parts stay fixed), never the literal value, in an existing test project that references the assembly; otherwise evaluate the property |
| Other build or packaging property, docs, comments, formatting | No new test. Verify by evaluating the property or inspecting the output |
| User says not to add tests | Respect it; still run the existing covering tests unless told not to run them |

## Workflow

Before the first edit, record the starting commit (`git rev-parse HEAD`) and `git status --short`.
If anything is already changed, save the output of `git diff --binary HEAD` and copies of
untracked files outside the repository as the pre-task snapshot.

### 1. Locate the tests

- Find test projects by searching project files (`*.csproj`, `*.vbproj`, `*.fsproj`) for
  `ProjectReference` entries pointing to each production project you'll change. Also check the
  solution file and `*.Tests` naming. Keep every referencing test project, not just the first.
- Open one neighboring test file and its fixture or helper to identify the harness
  (`WebApplicationFactory`/`TestServer`, bUnit, a Playwright fixture, Verify snapshots, or a custom
  base class) and how its tests decide pass or fail: expected or snapshot files, shared case data
  (such as `TheoryData` or a `*Source` class), or literal values.

### 2. Choose where the tests go, in this order

1. Extend the nearest test class and reuse its fixture. If neighboring tests read shared case
   data, add the new cases there when they fit every test that reads it.
2. If the test project holds only a placeholder (`UnitTest1`, `Assert.True(true)`), add a
   behavior-named file to it.
3. If no test project covers the changed project, that alone is no reason to skip tests: apply the
   decision table and stop conditions first, then create a minimal test project if an existing
   seam for the change can build and run here.
   If a UI or platform layer can't run, test what can, such as host-free logic (parsing,
   validation, filtering, totals, serialization, state). With a runnable seam, skip only for
   prototypes, a user-framed quick change, no repository build entry point, or a failed restore
   you attempted. List skipped behavior under `Not covered`.
   - Target a framework this machine can run: on Linux or macOS, `net8.0` rather than
     `net8.0-windows`. If the test target can't reference the app, link only the needed files
     (`<Compile Include="..\App\Logic\Quota.cs" Link="Logic\Quota.cs" />`) and only if their
     compilation matches the app's (check conditional symbols such as `#if WINDOWS`, generated
     code and relevant app wiring). Report linked-source tests as lower-layer evidence.
   - Never extract production code, add a parallel platform harness or change
     the architecture just to get a test; use an existing check or list the gap under `Not covered`.
   - Use `scaffold-dotnet-test-project` (when available), keeping the reference or linked-source
     choice above. Otherwise use the repository's test framework (or a standard SDK test template
     if none is established). Unless you link sources, run
     `dotnet add <test.csproj> reference <prod.csproj>`. Run `dotnet sln <sln> add <test.csproj>`
     for the solution CI uses (with no solution file, don't create one).
   - Put the test project in a sibling folder, outside the production project's folder. If it must
     nest under an SDK-style production project that picks up the folder through default items,
     exclude it in the production project. For `tests/`, set
     `<DefaultItemExcludes>$(DefaultItemExcludes);tests/**</DefaultItemExcludes>`.
     Nested test sources can cause CS0579 (duplicate attributes); `Compile Remove` alone can fix
     the build while still letting the Web SDK publish test-folder assets.
4. If the existing harness can't run here (missing browser, workload or service), test at the
   nearest runnable layer rather than rely on a test that never runs here. Lower-layer options
   include an in-process host, a component render or a service-level test, possibly with a local
   emulator the repository uses.

Only when the change is in ASP.NET Core, Blazor, gRPC or a reverse proxy, read
[references/web-and-ui-harnesses.md](references/web-and-ui-harnesses.md) before writing the test.
If that file is missing, continue with the order above and say so in the handoff.

### 3. Inventory the request

When the decision table calls for new tests, write draft `Requirement coverage:` lines in a
visible progress note before the first test edit (or right after writing the red-first test).
Make your next tool call in the same turn; the note is your checklist even if `code-testing` loads.
For each request item below, quote a few words and map it to a planned test, an existing test
whose assertion proves it, or `Not covered: <reason>`. Add diff-only items in step 4:

- each distinct behavior shown in a repro or example, including cases that already pass; map every
  example to evidence, and add a separate case only where it can regress independently;
- each "also" or second symptom;
- each "still", "keep", "must not" or "not supported" statement: a case proving that behavior holds;
- each equivalence class the request or task-owned diff implies: when an example stands for a class
  the request names or your change handles generically (such as every overload a shared check
  guards), test another member; an example is not a contract for members it doesn't cover;
- boundaries the change introduces: empty, zero, limit, limit ± 1.

**Red-first:** For a bug fix, reuse an existing reproducer or add one if the table calls for new
tests and a runnable seam is at hand. Give the reproducer one focused pre-fix run if the user's
test-run scope allows it. If you can't confirm the reported failure, report red as unverified and
proceed with the fix along the reported code path. A passing reproducer alone doesn't disprove the
report; conclude that no production change is needed only with other evidence, such as documented
intended behavior.

### 4. Sweep your diff and extend the list

Once the production change compiles (or is complete if it can't build here), sweep the diff
before writing tests other than the red-first test. Read `git diff <starting-commit>` hunk by hunk,
plus new files. Use the pre-task snapshot to exclude earlier edits, not your own edits to the
same files. Map each changed behavior as in step 3, including later fixes. Skip mechanical hunks
(renames, imports, formatting):

- For each condition, guard, fallback or catch you added or changed: the new or changed path, with
  a case for each caller, input kind or failure source (for a catch, an operation in the `try`)
  that can regress independently, and a contrast that should keep its old result, if one remains.
- For each error or rejection branch you wrote: a test that triggers it. For rejected input, use
  an input that breaks just the rule that triggers the rejection; keep the rest well-formed.
- For an accepted set you widened or narrowed, test the changed member wherever the check can
  regress independently. Also test an unchanged neighbor if one remains: a value or context
  still rejected after widening or still accepted after narrowing.
- For each changed member, check its siblings: other overloads, other implementations of the same
  interface, the sync or async twin, other callers of a changed shared helper, other syntax or entry
  points that reach the changed code, and the reverse transition (set, then clear). Cover each
  sibling whose behavior changed; leave the others alone.

### 5. Write the tests

Across the tests for this change, cover at least one item through the request's entry point
(public API, route, binding or command), not just the changed internal method. If only a lower
layer can run, test there and list the entry-point gap under `Not covered`. Compare JSON or XML
as parsed values; assert raw text only when the representation itself is the requested behavior.

- Assert the observable contract: return value, status code, emitted text, persisted state,
  rendered markup or event effect. When the full output is predictable, assert all of it; a
  presence, non-null, type-only or `Contains` check is not enough.
- Decide pass or fail the way neighboring tests do. Where they use expected or snapshot files,
  generate candidates with the repository's mechanism. Check requested changes against the request
  and all other output against independent evidence (an approved file, contract or pre-change
  baseline). If you can't verify the whole candidate, assert the specified behavior directly.
  For other checks, take expected values from the request or use literals; never derive them from
  the code under test. Never check an output only against another output of the changed code;
  when two forms must match, also assert one form's content.
- Keep one behavior per test method, named for its scenario and result, including browser and
  HTTP flows. Put inputs that differ only by data in data rows. Beyond the listed cases, skip
  inputs that repeat a branch.
- Don't wait on real timers with fixed sleeps: use the app's `TimeProvider` or a fake clock, or
  poll with a deadline. Don't share mutable static state between tests, or assert exact order or
  ids from state another test mutates.

### 6. Treat ad-hoc checks as drafts, not proof

If you probe with `curl`, a `node` or `python` script, a REPL, `dotnet run --file` or a temporary
project:

- move the assertions that matter into the repository's test project or established suite before
  finishing;
- delete the scratch files and projects;
- never keep a probe script as a substitute for a repository test; tests in another language
  (such as TypeScript Playwright tests) belong only in a suite the repository already has.

### 7. Treat existing and failing tests as evidence

- Add new tests rather than repurposing an existing test's scenario.
- Before changing an existing test's expected value, find the request sentence that requires the
  new value and run the test against your change if the user's test-run scope allows it. If your
  change breaks an expectation the request says stays ("still", "keep", "regardless") or doesn't
  ask to change, fix the code.
- Don't get green by deleting, skipping or loosening a failing test, including one you just wrote,
  or by switching off a harness check (such as skipping output verification). Find why it fails.
  The contract is the request plus existing expectations it doesn't ask to change. Fix your code
  only if it violates the contract. Correct your new test only if its setup or expectation is
  wrong. Report unresolved failures.
- Review each snapshot `.received` diff before accepting it, then remove leftover `.received` files.

### 8. Verify at the right breadth

- A user-named test subset or an instruction not to run tests overrides the default run below.
  Follow that instruction and report the omitted scope as not done.
- Iterate with the narrowest filter in one project at a time. Run the final scope once **after
  the last code or test edit, even if it's formatting-only**. If it prompts edits, resume
  focused runs, then rerun the final scope.
- By default, run every test project that directly references a changed production project or
  holds tests you added or changed. Run one target unfiltered per project and at least the
  covering classes on other runnable targets.
- If that is more than about three projects, or one is very large or slow (tens of thousands of
  tests, or a browser, device or real-service suite), run the covering test classes plus one
  broader scope (their namespace, or the most affected project unfiltered), and state the scope,
  naming any referencing project you didn't run. That declared scope counts as the final run.
- Runnable targets are frameworks with a compatible installed runtime (`dotnet --list-runtimes`
  for modern .NET). Include .NET Framework only if the existing test setup runs it here. Name
  the frameworks you couldn't run.
- If a suite needs an unavailable service (database, broker, browser), run the in-scope tests
  that don't need it (repository fakes, in-memory providers, a unit category). Report tests
  affected only by the outage as blocked or, if they never executed, not run. Do not report them
  as passed or as code failures.
- Before handoff, rerun unresolved failures in pre-existing tests by name (and framework, if
  applicable) with the change and on the pre-task baseline. If permitted, create a fresh detached
  worktree outside the repository (`git worktree add --detach <path> <starting-commit>`),
  restore relevant pre-task edits there (`git apply`, plus copies of untracked files), and test
  from artifacts built there. Remove that worktree and its outputs; never use `git stash`.
  Report both outcomes: the same failure on both is pre-existing; a repeat failure with the
  change and a baseline pass is a regression. If either rerun is blocked or not permitted, the
  baseline is uncertain, the runs aren't comparable, or neither case fits, report attribution
  as unverified. Handle new-test failures under step 7.
- Apply the same final-run breadth to established suites in another language, with their own
  runner and filters. For .NET command syntax, use `run-tests` if available, else the repository's
  documented .NET test command. With neither, use the existing build and test runner for classic
  non-SDK projects. For SDK-style projects that support `dotnet test`, use
  `dotnet test <project-file>` in VSTest mode or `dotnet test --project <project-file>` when
  `global.json` selects native Microsoft.Testing.Platform mode.

## Handoff

The coverage list from steps 3 and 4 becomes this block; update it as tests land. List each
distinct item once, including each behavior your summary claims. For an item without a test,
add one or use `Not covered: <reason>`. If an item has tests but none ran here, use
`Not covered: not run`.

Before the handoff, check `git status` and make sure no scratch files, probe scripts or `.received`
files from this task remain. End the final message, or the completion summary if you submit one,
with this block, even after a prose summary. If `code-testing` handles an explicitly broad test
request, use its table instead; never emit both.

```text
Requirement coverage:
- <request item, or changed path from the diff: new, old or sibling> -> <new or existing test name>
- <item> -> Not covered: <why>
Test files: <paths; mark a new test project as new>
Expectations changed: <test: the request sentence that requires the new value>, or none
Final run after the last code or test edit, accounting for each test project from step 1:
- <exact command> -> Passed: N, Failed: N, Skipped: N
- Not done / blocked, if any: <scope and why>
Unexpected failures: <test: result with the change; for pre-existing tests, baseline command and
  outcome if attempted, and reason if attribution is unverified>, or none
```

Never claim a run that didn't complete. A failed restore or build is not a test result: name the
failing phase and its first error.

## Stop conditions

- The production change remains the primary deliverable; don't reduce fix effort to write tests.
- Trace the report's evidence (stack trace, error or failing component) to the cause. Fix the
  layer at fault, not the one easiest to test. If that layer can't be tested here, test the
  nearest runnable layer (step 2) and list the gap.
- Don't expand into a broad suite or coverage drive the user didn't ask for; explicit broad test
  requests belong to `code-testing` (when available).
- Don't create test projects for docs, config-only or packaging tasks; test behavior-changing
  configuration only in an existing test project.
- Don't add test packages beyond what the new test needs; reuse the repository's test framework.
- If `code-testing` also loads, use it for test design within step 5's rules. Unless the user asked
  for broad or comprehensive tests, keep tests for this change focused and use this skill for
  placement, the request inventory and diff sweep, the final run and the handoff. Without
  `code-testing`, apply these rules alone.
