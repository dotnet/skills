# Coverage Analysis

## Purpose

Explain what .NET coverage evidence proves, reconcile target arithmetic, and
identify the code blocking progress. Add complexity/CRAP ranking only when the
user explicitly asks for risk hotspots, CRAP, priorities by risk, or refactoring
safety.

**Contents:** choose a path · existing evidence · fresh collection ·
arithmetic · response sizing · optional reports · validation.

## When to Use

Use this skill for interpreting supplied .NET line/branch/condition evidence,
coverage gaps and plateaus, target arithmetic, or explicit project-wide
coverage-backed risk analysis.

## When Not to Use

- **Named method, class, or file CRAP/refactoring-safety analysis** — read [named-target CRAP](crap-score.md)
- **Static source-to-test pairing, files with no tests, or writing tests** — use `test-authoring`
- **Read-only behavioral gap analysis** — use `test-review`; executing mutation verification or closing the gaps belongs to `test-evidence`
- **Test trait/category distributions or tagging by test type** — use `test-evidence`
- **General test execution** unrelated to coverage or CRAP analysis
- **Only collecting .NET coverage or printing a raw percentage with no diagnosis** — read [command selection](run-tests.md); non-.NET coverage is out of scope

## Inputs

| Input | Required | Default | Description |
|-------|----------|---------|-------------|
| Project/solution path | No | Current directory | Path to the .NET solution or project |
| Line coverage threshold | No | 80% | Minimum acceptable line coverage |
| Branch coverage threshold | No | 70% | Minimum acceptable branch coverage |
| Existing Cobertura path | No | Discover only if not supplied | Preferred input; never rerun tests when usable |
| CRAP threshold | No | 30 | Used only for explicit risk/CRAP requests |
| Hotspot count | No | 3 | Explicit risk requests only; cap at 10 unless the user asks for more |

Discover optional inputs from the workspace. Do not ask for a project path when
the current directory or a supplied report is sufficient.

## Choose the smallest matching path

| User intent | Required work | Do not do |
|-------------|---------------|-----------|
| Explain a supplied excerpt, condition, or summary | Answer directly from the supplied evidence | Tools, CRAP, discovery, report files |
| Interpret a supplied Cobertura path or diagnose a plateau | Read that report, reconcile totals, name all material gaps, answer directly | Rerun tests, install tools, compute CRAP, or generate files unless explicitly requested |
| Rank risk hotspots, compute project-wide CRAP, or assess refactoring safety | Use the supplied/existing report, read [risk guidelines](coverage-guidelines.md), and compute CRAP before ranking | Coverage-only ranking or a full report template unless requested |
| Analyze coverage when no usable report exists and collection is in scope | Follow the [collection path](#collection-path), then analyze the Cobertura | Choose a test command independently; CRAP unless risk was requested |
| Produce a full Markdown/HTML/CSV report | First deliver the direct answer; then read [Markdown output format](coverage-output-format.md) or [HTML/CSV report generation](coverage-report-generation.md) | Report generation before the answer |

Words such as **analyze coverage**, **what is blocking coverage**, or **why is
coverage stuck** do not by themselves request CRAP. Explicit signals include
**risk hotspot**, **CRAP**, **complexity-weighted priority**, **safe to refactor**,
or an equivalent request to combine complexity with coverage.

## Existing-data fast path

When the user supplies a coverage excerpt, summary, or valid Cobertura path:

- Treat it as authoritative input and start there.
- Do not discover the solution or test projects unless source mapping is necessary.
- For supplied-data analysis, use file tools and non-shell computation. Do not
  run tests, install tools, add a coverage package, or read
  [setup and discovery](coverage-setup-discovery.md). Report generation is a
  separate action only when explicitly requested.
- Do not write `coverage-analysis.md` or create a report directory unless the user
  requested a saved/full report.
- For interpretation and plateau questions, parse only the evidence needed to
  answer. For explicit project-wide risk requests, follow the evidence and
  calculation rules in the [risk guidelines](coverage-guidelines.md).

A failed read/view operation is not proof that a named path does not exist.
Classify the failure, then make one targeted existence probe and use a normalized
path or alternate reader only for confirmed tool availability, transport, or
path-normalization failures and only after verifying the canonical path remains
inside the workspace. Stop on content-exclusion, permission/policy,
workspace-boundary, or unknown failures. Report a missing path only when the
independent probe also fails; do not broaden the search or substitute another
artifact.

## Collection path

Use this path only when no usable coverage evidence exists, the requested
analysis requires it, and collection is in scope. Do not switch a supplied-data
or advisory request to execution without collection being in scope.

1. Read [setup and discovery](coverage-setup-discovery.md).
2. Prefer existing Cobertura discovered under the requested root if it matches
   the scope and any requested revision or freshness requirement.
3. If none exists, follow [command selection](run-tests.md) for overlay,
   platform, runner, and command selection. Collect Cobertura once per
   entry point selected under the setup and discovery scope rules. Report
   actual exit codes and test counts.
4. Analyze the resulting Cobertura. Compute CRAP only if risk analysis was
   explicitly requested.

When the workspace contains the project/test manifests needed by this path,
perform discovery and collection directly. Do not ask the user to attach files
or pre-run coverage that this path lets you inspect and generate.

Do not modify test or production source. Use existing coverage providers by
default. Change coverage dependencies or test-project configuration only with
explicit authorization; report the change and how to undo just that change.

The automatic collection path is for SDK-style projects. For classic non-SDK or
`packages.config` projects, use only a repository-owned coverage command. If none
exists, stop and request Cobertura XML. Never migrate the project, inject an
SDK-style provider, create a wrapper project, or report substitute coverage from
another assembly.

## Interpretation and arithmetic invariants

- A line hit proves execution, not both decision outcomes.
- `condition-coverage="50% (1/2)"` proves one reported outcome ran, but not which
  one. Recommend forcing the opposite outcome. Without source, never invent likely
  predicates or claim whether true or false is missing. State that compound
  predicates need independently exercised operands and short-circuit combinations
  when applicable; do not infer the exact combinations without source or fuller XML.
- Derive overall totals from Cobertura's covered/valid line counts. For target
  `T`, required covered lines are `ceiling(valid lines × T)`.
- Projected coverage is `(current covered lines + newly covered distinct lines) /
  valid lines`. State assumptions such as fully covering a method.
- When asked whether one member can reach a target, show its maximum projected
  total and at least one concrete sufficient combination of supplied members or
  line gains. If no supplied combination is sufficient, say so.
- For a multi-member target, name the exact combination and resulting covered /
  valid total; saying only "combine it with another member" is incomplete.
- Reconcile member gaps against project totals. Method line ranges can overlap or
  omit class-level lines, so do not sum method counts as project truth.
- Never call one member the **sole**, **entire**, or **all** remaining gap unless
  its distinct uncovered lines exactly reconcile with the project total and no
  other below-threshold member remains.
- For plateau and target reconciliation, name every supplied or extracted
  below-threshold member in scope. For a project-wide risk ranking, apply the
  separate sizing rule in the [risk guidelines](coverage-guidelines.md).

## Response contract

Answer the user's question in the first 2–4 sentences.

- **Excerpt or arithmetic question:** one explanation plus the next test or member
  priority. No dashboard.
- **Existing-report interpretation or plateau:** overall line/branch coverage,
  blocking members, reconciled target impact, and 1–3 recommendations. Use at
  most one compact table.
- **Explicit risk/CRAP request:** top 3 actual hotspots by default, supporting
  complexity/coverage/CRAP values, remaining flagged count, and 1–3 priorities.
  Exclude fully covered low-risk methods from the hotspot table. Never exceed 10
  rows unless the user requests a larger count. For refactoring safety, rank risky
  methods by CRAP rather than raw coverage alone, then name comparatively safe
  well-covered methods separately.
- **Explicit full report request:** read [Markdown output format](coverage-output-format.md).
  Save the report only then.

Report only artifacts that exist. Do not announce inaccessible output paths or
failed optional file writes when no file was requested.

## Optional reports

HTML/CSV/markdown files are not part of normal analysis. Generate them only when
the user explicitly requests report files or a CI artifact.

1. Deliver the direct coverage/risk answer first.
2. For a full Markdown report, read [Markdown output format](coverage-output-format.md)
   and save it.
3. For HTML/CSV, read [report generation](coverage-report-generation.md). Do not
   install ReportGenerator before the direct answer or retry a failed install.

## Validation

- Confirm a supplied report was used without test execution or tool installation.
- Reconcile covered, valid, and uncovered line totals before projecting impact.
- Confirm every stated blocker comes from supplied or extracted evidence.
- If CRAP was requested, spot-check one score using the [risk guidelines](coverage-guidelines.md).
- If files were requested, verify they exist before reporting their paths.

## Common Pitfalls

- **No Cobertura from collection** — report the collection failure; do not invent
  substitute coverage.
- **Compiler-generated method names** — verify suspicious async, lambda, or local
  function names against source before presenting them as user-authored members.
- **Failed tests** — test exit code 1 may still leave usable coverage. Verify
  the report, continue with a warning, and distinguish this from a build or
  restore failure that stopped collection.
