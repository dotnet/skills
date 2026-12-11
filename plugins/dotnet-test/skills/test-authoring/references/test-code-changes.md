# Test Code Changes

Use when a task requests or makes a C#/.NET production change, regardless of edit order. Use
the decision table below to decide whether to add or extend durable tests in the repository's
test project, and this guide to choose the final test run. Curl, scripts, and temporary
projects are not substitutes for durable tests. Not for docs, comments, or formatting alone;
tests for code outside the task's production change ([code-testing.md](code-testing.md));
test command syntax only (`dotnet-test-runner`); or read-only test reviews (`test-review`).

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

Before the first edit, record the starting commit (`git rev-parse HEAD`) and `git status --short`
without exporting any files. Paths already changed predate the task. Leave unrelated dirty or
untracked files unread, unedited and uncopied. Then locate the tests and decide where they will go.

### 1. Locate the tests

- Before project lookup, opening any test file, or choosing a harness, names, layout, or
  categories, read only the [Repository overlay section of `writing-mstest-tests.md`](writing-mstest-tests.md#repository-overlay).
  Check the `test-authoring.md` overlay first and follow the section's validation and precedence rules.
  Only if that overlay is absent, use these fallbacks after project lookup:
  - For a suitable existing project, identify its framework from its package references or SDK
    declaration. Check and apply the legacy `writing-mstest-tests.md` overlay only for MSTest.
  - If no suitable project is found and step 2 calls for scaffolding, read the
    [Repository overlay section of `scaffold-dotnet-test-project.md`](scaffold-dotnet-test-project.md#repository-overlay)
    and follow its legacy-overlay rules before choosing the harness, target, reference strategy,
    or project layout.
- Find test projects by searching `*.csproj` files for `ProjectReference` entries pointing to each
  production project you'll change. Also check the solution file and `*.Tests` naming.
- Open one neighboring test file and its fixture or helper to identify the harness:
  `WebApplicationFactory`/`TestServer`, bUnit, a Playwright fixture, Verify snapshots, or a custom
  base class.

### 2. Choose where the tests go, in this order

1. Extend the nearest test class and reuse its fixture.
2. If the test project holds only a placeholder (`UnitTest1`, `Assert.True(true)`), add a
   behavior-named file to it.
3. If no test project covers the changed project, that alone is no reason to skip tests: create one
   minimal test project when an existing seam for the changed behavior can build and run here,
   including host-free logic (parsing, validation, filtering, totals, serialization, state) in a UI,
   device or sample app. Apply the decision table and stop conditions first. With a runnable seam,
   skip only for prototypes, a user-framed quick change, no repository build entry point, or a
   failed restore you attempted. If you skip, list the behavior under `Not covered`.
   - Target a framework this machine can run: on Linux or macOS, `net8.0` rather than
     `net8.0-windows`. If the test target can't reference the app, link only the needed files
     (`<Compile Include="..\App\Logic\Quota.cs" Link="Logic\Quota.cs" />`) and only if their
     compilation matches the app's (check conditional symbols such as `#if WINDOWS`, generated
     code and relevant app wiring). Report linked-source tests as lower-layer evidence.
   - Never extract production code, add a parallel platform harness or change
     the architecture just to get a test; use an existing check or list the gap under `Not covered`.
   - Follow [scaffold-dotnet-test-project.md](scaffold-dotnet-test-project.md), keeping the
     reference or linked-source choice above. Use the repository's test framework (or a standard
     SDK test template if none is established). Unless you link sources, run
     `dotnet add <test.csproj> reference <prod.csproj>`. Run `dotnet sln <sln> add <test.csproj>`
     for the solution CI uses (with no solution file, don't create one). If CI uses a `.slnf`,
     also include the test project path in that filter's `solution.projects` list; adding it only
     to the underlying solution does not include it in filtered CI runs. Validate through the
     exact CI entry point.
   - Put the test project in a sibling folder, outside the production project's folder. If it must
     nest under an SDK-style production project that picks up the folder through default items,
     exclude it in the production project. For `tests/`, set
     `<DefaultItemExcludes>$(DefaultItemExcludes);tests/**</DefaultItemExcludes>`.
     Nested test sources can cause CS0579 (duplicate attributes); `Compile Remove` alone can fix
     the build while still letting the Web SDK publish test-folder assets.
4. If the existing harness can't run here (missing browser, workload or service), test at a lower
   layer that can run, such as an in-process host, a component render or a service-level test,
   rather than abandon the test.

Only when the change is in ASP.NET Core, Blazor, gRPC or a reverse proxy, read
[web-and-ui-harnesses.md](web-and-ui-harnesses.md) before writing the test.

### 3. Inventory the request before writing tests

List the distinct observable requirements the request states or shows, then give each a test case,
an existing assertion that already proves it, or a `Not covered` line with the reason:

- each distinct behavior shown in a repro or example, including cases that already pass;
- each "also" or second symptom;
- each "still", "keep", "must not" or "not supported" statement: a case proving that behavior holds;
- each equivalence class the request or task-owned diff implies: when an example stands for a class
  the request names or your change handles generically (such as every overload a shared check
  guards), test another member; an example is not a contract for members it doesn't cover;
- boundaries the change introduces: empty, zero, limit, limit ± 1.

Test at least one item through the entry point the request uses (the public API, route, binding or
command it names), not only the internal method you changed. If only a lower layer can run, test
there and list the entry-point gap under `Not covered`. Compare JSON or XML as parsed values;
assert raw text only when the representation itself is the requested behavior.

### 4. Write the tests

- Assert the observable contract: return value, status code, emitted text, persisted state,
  rendered markup or event effect. When the full output is predictable, assert all of it; a
  presence, non-null, type-only or `Contains` check is not enough.
- Keep one behavior per test method, named for its scenario and result. Put inputs that differ
  only by data in data rows, and stop adding inputs that only repeat a branch.
- Don't wait on real timers with fixed sleeps: use the app's `TimeProvider` or a fake clock, or
  poll with a deadline. Don't assert exact order or ids from shared state another test mutates.
- For a regression, run the new test before the fix when that is cheap, or confirm it would fail on
  the original behavior.

### 5. Sweep your diff after the fix compiles

Review `git diff <starting-commit> -- <task paths>` hunk by hunk, plus new files from this task.
On paths that were already dirty, review hunks from your edits, not pre-task changes. Don't skip
the whole path:

- For each condition, guard, fallback or catch you added or changed, cover the new or changed
  path and a contrast that should keep its old result, if one remains.
- For each changed member, check its siblings: other overloads, other implementations of the same
  interface, the sync or async twin, other callers of a changed shared helper, other entry points,
  and the reverse transition (set, then clear). Cover each sibling whose behavior changed; leave
  the others alone.

### 6. Treat ad-hoc checks as drafts, not proof

If you probe with `curl`, a `node` or `python` script, a REPL, `dotnet run --file` or a temporary
project:

- move the assertions that matter into the repository's test project or established suite before
  finishing;
- delete the scratch files and projects;
- never keep a probe script as a substitute for a repository test; tests in another language
  (such as TypeScript Playwright tests) belong only in a suite the repository already has.

### 7. Treat existing tests as evidence

- Add new tests rather than repurposing an existing test's scenario.
- Before changing an existing test's expected value, find the request sentence that requires the
  new value and run the test against your change if the user's test-run scope allows it. If your
  change breaks an expectation the request says stays ("still", "keep", "regardless") or doesn't
  ask to change, fix the code.
- Never delete, skip or loosen a failing test to get green: fix the code, or report the failure.
- Review each snapshot `.received` diff before accepting it, then remove leftover `.received` files.

### 8. Verify at the right breadth

- A user-named test subset or an instruction not to run tests overrides the default run below.
  Follow that instruction and report the omitted final run as not done.
- Iterate with the narrowest filter.
- **After the final edit, including test-only or formatting edits**, run unfiltered every test
  project that directly references a changed production project or holds tests you added or
  changed.
- If that is more than about three projects, or one is very large or slow (tens of thousands of
  tests, or a browser, device or real-service suite), run the covering test classes plus one
  broader scope (their namespace, or the most affected project unfiltered), and state the scope.
  That declared scope counts as the final run.
- Before reporting any executed scope as passed, including a user-named subset, validate its
  results under the
  [report-safe naming and result validation section](unit-test-generation.md#report-safe-test-names-and-result-validation)
  of `unit-test-generation.md`; read only that section for this check. Step 8 sets the run scope.
- If a suite needs an unavailable service (database, broker, browser), run the in-scope tests
  that don't need it (repository fakes, in-memory providers, a unit category). Report tests
  affected only by the outage as blocked or, if they never executed, not run. Do not report them
  as passed or as code failures.
- Before calling a final-run failure unrelated, rerun the same failing test by name with the
  change and on a baseline. If isolation is permitted and the failing test's pre-task inputs are
  available, create a fresh detached worktree outside the repository that you own
  (`git worktree add --detach <path> <starting-commit>`). Restore only the pre-task edits to files
  the failing test depends on (`git apply` of just those paths, plus copies of just those untracked
  files), and test from artifacts built there. Never export unrelated dirty or
  untracked files. Remove the worktree and its outputs afterwards; never use `git stash`. If
  isolation isn't permitted, don't copy files elsewhere. Report both outcomes: the same
  failure on both is pre-existing; a repeat failure with the change and a baseline pass is a
  regression. If pre-task inputs are unavailable, the baseline is uncertain, the runs aren't
  comparable, or neither case fits, report attribution as unverified.
- Apply the same final-run breadth to established suites in another language, using their own
  runner and equivalent filters. For routine .NET verification, use the repository's documented
  test command, the existing build and test runner for classic non-SDK projects, or
  `dotnet test <test.csproj>` (`dotnet test --project <test.csproj>` when `global.json` selects
  native Microsoft.Testing.Platform mode). Load `dotnet-test-runner` for a zero-test run with no
  established cause or a filter, platform, or option mismatch, when the runner is unclear or no
  valid default exists, or when non-obvious command or flag selection is itself the deliverable.
  Handle an established test or test-project wiring defect (such as a known project missing from
  the CI entry point) directly in `test-authoring`, without loading the runner to diagnose it.
  Use a caller-supplied runnable command if it covers the requested scope. Naming a test subset
  is not, on its own, a reason to load the skill.

## Handoff

Build the requirement coverage list during steps 3 and 5, not at the end. An item without a test
is a test to add now or a `Not covered` line with its reason. Use one line per distinct item; if
the request and diff describe the same behavior, list it once. A one-condition fix usually needs
two lines: the changed case and its contrast.

Before the handoff, check `git status` and make sure no scratch files, probe scripts or `.received`
files from this task remain. End the final message with this block, even after a prose summary. If
[code-testing.md](code-testing.md) handles an explicitly broad test request, use its table instead;
never emit both.

```text
Requirement coverage:
- <request item, or changed path from the diff: new, old or sibling> -> <new or existing test name>
- <item> -> Not covered: <why>
Test files: <paths; mark a new test project as new>
Expectations changed: <test: the request sentence that requires the new value>, or none
Final run after the last code or test edit: <exact command> -> Passed: N, Failed: N, Skipped: N
  (or not done / blocked: <scope and why>)
Report artifacts: <paths validated from this run; any unvalidated paths with reasons>, or not configured
Unexpected failures: <test: result with the change; on the baseline, or why unverified>, or none
```

Never claim a run that didn't complete. A failed restore or build is not a test result: name the
failing phase and its first error.

## Stop conditions

- The production change remains the primary deliverable; don't reduce fix effort to write tests.
- Don't expand into a broad suite or coverage drive the user didn't ask for; explicit broad test
  requests belong to [code-testing.md](code-testing.md).
- Don't create test projects for docs, config-only or packaging tasks; test behavior-changing
  configuration only in an existing test project.
- Don't add test packages beyond what the new test needs; reuse the repository's test framework.
- For focused work, use this file for placement, the request inventory and diff sweep, the final
  run, and the handoff. Beyond the report-safe section required by Step 8, consult
  [code-testing.md](code-testing.md) and [unit-test-generation.md](unit-test-generation.md) only
  for relevant test design guidance.
