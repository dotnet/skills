# Explicit Risk/CRAP Analysis

Read this file only when the user explicitly asks for project-wide risk
hotspots, CRAP scores, complexity-weighted priorities, or refactoring safety.
Do not read it for supplied-excerpt interpretation, plateau diagnosis, or target
arithmetic alone.

## Compute the risk data

For supplied-data or advisory work, use file tools and a non-shell calculator.
Validate the requested method identities and measured coverage before ranking.
Compute scores from known per-method complexity and actual line-hit counts;
leave methods with missing or ambiguous measurements unscored. Do not invent
an aggregate for overlapping reports or report inexact branch counts as exact.

When shell execution is in scope, use PowerShell 7 from the target workspace.
Resolve both script paths relative to this skill's `SKILL.md`, not to that
workspace. Set `$reports` to the actual in-scope Cobertura paths and assign the
requested/default thresholds and count before running:

```powershell
& "<skill-directory>/scripts/Compute-CrapScores.ps1" `
    -CoberturaPath $reports `
    -CrapThreshold $crapThreshold `
    -TopN $topN `
    -OutputFormat json-v1

& "<skill-directory>/scripts/Extract-MethodCoverage.ps1" `
    -CoberturaPath $reports `
    -CoverageThreshold $lineThreshold `
    -BranchThreshold $branchThreshold `
    -Filter below-threshold `
    -OutputFormat json-v1
```

[Compute-CrapScores.ps1](../scripts/Compute-CrapScores.ps1) emits supported
aggregate line/branch coverage, method counts, flagged counts, and sorted
hotspots. [Extract-MethodCoverage.ps1](../scripts/Extract-MethodCoverage.ps1)
emits the below-threshold methods. Use both for explicit project-wide risk
work when execution is in scope. Read diagnostics and retain the distinction
between complete and partial evidence: exit 2 is invalid input, and exit 3
means incomplete/unrepresentable data, not a successful complete analysis.
An unknown or bounded measurement is not zero; present only supported values
or bounds and report what's missing. The extraction output can include methods
with unknown coverage; do not call those methods below threshold without
evidence.

CRAP is:

`CRAP(m) = complexity² × (1 − lineCoverage)³ + complexity`

A method at 100% coverage therefore has CRAP equal to its complexity. Use 30 as
the default flagged threshold. Project-wide flagging is independent of the
named-target risk bands: a 15–30 score is High for a named target but not
flagged by the default project threshold.

## Scale the output

- Show the top 3 actual risk hotspots by default.
- Exclude fully covered low-risk methods from the hotspot table.
- State how many additional methods exceeded the threshold instead of listing
  them all.
- Honor a user-supplied count up to 10. Exceed 10 only when explicitly requested.
- For five or fewer below-threshold members, name all of them. For larger sets,
  show the top hotspots and summarize the remaining count and range.
- Give 1–3 recommendations ordered by expected risk reduction.

## Prioritize

- **HIGH** — CRAP exceeds its threshold and coverage is below its threshold.
- **MED** — one of those two risk conditions applies.
- **LOW** — below coverage threshold but complexity is at most 2.

Prefer complex uncovered critical paths (authentication, payment, data access,
error handling). Deprioritize trivial getters, generated code, migrations, and
configuration glue.

Do not project a CRAP reduction from an arbitrary target without showing the
assumption. Recalculate with the stated projected method coverage.

Do not generate tests during analysis. Recommend focused test cases;
implementation is a separate follow-up.

## Style

- Lead with the risk verdict, not setup narration.
- Quantify recommendations only from actual line/coverage evidence.
- Use one compact hotspot table. Do not append the full report template unless
  the user requested a report.
