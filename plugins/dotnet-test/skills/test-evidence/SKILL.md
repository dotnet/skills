---
name: test-evidence
description: >-
  ALWAYS USE when tagging or classifying tests with traits, proving tests detect
  a specific code change, or verifying/closing surviving mutation gaps in ANY
  language: tag, label, categorize, or audit existing tests by standard traits
  (positive, negative, boundary, critical-path, smoke, regression; audit
  happy-vs-error mix; Go defaults to reports); prove tests catch a PR, commit,
  bug fix, or feature defect with authorized red-green counterfactual runs, or
  statically predict detection for that identified change; verify surviving mutations (including
  guard/exception cases) or close verified gaps in a partial suite. DO NOT USE
  for grading or reviewing a supplied test (A-F, Pass/Failed, readiness),
  existing-suite blind spots, or "would tests catch a bug?" without an
  identified change or explicit mutation run request, or static
  gap/quality/smell/assertion reviews (all test-review); new suites (test-authoring); runner-only
  tasks (dotnet-test-runner); C# seams (dotnet-testability).
license: MIT
---

# Test Evidence

Read only the files listed for the matching intent.

## Intent → reference

| Intent | Read |
|---|---|
| Red-green proof for an identified change, PR, or commit | [references/test-value-evidence.md](references/test-value-evidence.md) |
| Tag, classify, or audit the trait mix of existing tests | [references/test-tagging.md](references/test-tagging.md) plus [references/tagging-language-matrix.md](references/tagging-language-matrix.md), read in parallel |
| Execute mutation verification or close verified gaps | [references/test-gap-verify.md](references/test-gap-verify.md); add [references/mutation-catalog.md](references/mutation-catalog.md) for an exhaustive audit or when mutation operators for an unfamiliar language are needed |

## Side-effect gating

| Reference | Default | Only on explicit request |
|---|---|---|
| `test-value-evidence.md` | Read-only static assessment; conclusions are static predictions | Paired counterfactual runs, only in an owned isolated checkout or directory; never mutate the user's working tree |
| `test-tagging.md` | `audit`, `classify`, `report` are always read-only | `tag`/`apply` edit automatically only for `auto-edit` frameworks; `convention-based` frameworks only after the user explicitly confirms the convention; `report-only` frameworks (including XCTest) are never edited, including project/test-plan files: emit the classification report only. Verify edits with a discovery-only or compile command; load `dotnet-test-runner` only for a non-obvious .NET runner or filter syntax |
| `test-gap-verify.md` | Static inventory, no mutation | Temporary mutations only when the user requests survivor verification, an exhaustive mutation audit, or gap closing (to verify candidates before writing tests); follow Step 6 in that reference for isolation, snapshots, and conflict-safe restoration. Add tests only for verified survivors or demonstrated **No coverage** outcomes, and only when gap closing was requested |

## Workflow

1. Match the request to one intent above; ambiguous verbs default to the read-only mode.
2. Lock the authority the user granted. Never exceed it.
3. Follow the selected workflow. If the change under proof cannot be identified, report the missing scope instead of auditing the workspace.
4. Report only evidence obtained, keeping executed results, static predictions, and unverified items distinct.

```text
authority: read-only (default) | isolated execution | edit tests or tags
evidence : executed | static prediction | unverified   (never merged into one count)
cleanup  : follow the selected workflow; remove owned temp files after any required restoration and baseline checks
```

## Route elsewhere

| Need | Skill |
|---|---|
| Smells, assertion quality, A-F per-test grading, static gap analysis | `test-review` |
| Writing or repairing tests, new suites, test-project scaffolding | `test-authoring` |
| Non-obvious .NET test commands or filters, platform detection, coverage, CRAP | `dotnet-test-runner` |
| Production seam refactoring for testability | `dotnet-testability` |
