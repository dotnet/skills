# Static Test Gap Analysis

Answer **which caller-visible production behaviors could change without an
existing test failing?** Inventory public outcomes before proposing
hypothetical changes. This is a standalone advisory review, not per-test
grading or revision-bound proof.

[Scope](#1-set-scope) · [Inventory](#2-inventory-public-outcomes) ·
[Candidates](#3-admit-only-observable-candidates) ·
[Classification](#4-rank-and-classify) · [Report](#output-contract)

## 1. Set scope

Discover production and test files from manifests and file types. After a
narrow search misses, inspect the current workspace for the relevant component
before asking for paths. Use the matching `lang-<language>.md` in this directory
when discovery or assertion semantics are unclear. If it is unavailable,
report the evidence limit and use the pinned framework; do not search
installation directories.

| Request | Action |
|---|---|
| One component or named risk | Inventory every high-risk public outcome in scope, not the whole repository. |
| General small-component review | Inventory distinct outcomes and map them to existing tests and assertions. |
| Explicit exhaustive read-only audit | Read [mutation-catalog.md](mutation-catalog.md) and classify all meaningful candidates statically. |
| Per-test evidence for grading | Use [per-test-read-only.md](per-test-read-only.md) instead of this suite workflow. |
| Execute or verify mutations, or close a verified survivor or a statically demonstrated **No coverage** outcome in a partial suite with tests, or confirm that closure | Recommend `test-evidence` as the handoff. |
| Create a new suite, or add or repair ordinary tests | Recommend `test-authoring` as the handoff. |

For a named risk, state a one-line public-outcome allowlist before reading
production code. A method writing an outcome does not make it in scope.
For `money math`, allow computed or returned amounts, rates, tier/boundary
choice, percentage base/order, floors/caps, and rounding; exclude non-monetary
state predicates (including derived booleans), identity, and formatting. Read
private code only to trace an allowed public outcome.

Do not run a baseline, tests, production code, or mutations. Do not write a
plan artifact, dashboard, or tests. State the static limitation once: survival
is unverified, but unreachable outcomes and exact expectations derived from
source are evidence, not guesses. Keep every distinct unasserted outcome in
the inventory even if a separate verification phase would only sample a few.

## 2. Inventory public outcomes

For each in-scope public entry point, map
`public input/sequence → expected outcome → existing assertion → gap`:

- Input partitions: classifier arms, compound conditions, invalid and
  nearest-valid guard boundaries, and defaults.
- Independent observations: returned field/variant, exception type, invalid
  input acceptance, public state change, or external side effect.
- Private-helper composition, constants/rates, rounding, retries, cancellation,
  and error propagation as observed through a public caller.

One asserted field does not cover another. A tested allow result does not cover
its denial. Trace existing assertions through public callers and shared
branches before declaring no coverage.

**Money math:** Inventory the no-op path, every rate/tier and exact boundary,
operation order, percentage base/composition, floors/caps, and rounding.
Trace the full private-helper chain to the public result. A broad range does
not pin an exact amount. For every actionable money row, derive a witness
input and its exact original result, not just “assert the exact amount.”

**Ordered guards and retries:** Inventory invalid below minimum, first valid,
last allowed/retryable, first blocked, and later blocked. For `value >= limit`
use `limit - 1`, `limit`, and `limit + 1`; the last exposes narrowing to
`value == limit`. Inventory every accepted and rejected error class. If
matching is polymorphic, include a representative derived accepted type to
expose unintended exact-runtime-type matching. A test at the first blocked
value does not protect the last allowed or later blocked value.

**Authorization:** Enumerate relevant identities/roles, resource classes, and
actions. Inventory denial (`false`, forbidden) and unchanged-role outcomes
before exploring allowed-path variants. On permission-returning APIs, map every
distinct role/resource class and each capability independently; on dispatch
APIs, map read/write/delete-style branches including denials; on role/state
transitions, map accepted, rejected, invalid, null, and empty inputs, including
those that must leave state unchanged.

**Completeness checkpoint:** Account for every independent mode/flag, both zero
and negative for `<= 0`, each guard boundary, classifier arm, action, denial,
each accepted exception class, and a representative derived accepted exception
when matching is polymorphic. For a removed guard, trace the fallthrough: if
it changes nothing publicly and still produces the same exception type, it is
equivalent unless finer exception metadata is an established contract.

## 3. Admit only observable candidates

Replay the exact hypothetical edit against every existing asserted input or
sequence, holding all arguments fixed. If a changed return, exception, state,
or side effect fails a relevant assertion, the edit is **Likely killed**.
Indirect assertions count; a dedicated test is unnecessary. Never compare the
mutant on one input with the original on another.

For a possible survivor, supply a distinguishing
`witness → original observation → mutant observation`. Trace the full call
chain; if the latter two do not differ publicly, choose another witness or
drop the candidate. Give the same witness in the smallest proposed test and
explain why existing assertions would not detect the change.

Exclude:

- Edits that insert or reorder statements rather than changing or removing an
  existing expression, condition, constant, return, or side effect.
- Non-compiling edits, including removing a declaration still referenced.
- Overflow, exception message/`ParamName`, and other semantics not established
  by the current contract, source intent, or tests.
- Guards or short-circuits that fall through to the same return, exception,
  state, and side effects; private representation changes no public
  input/sequence can distinguish.
- A proposed test that passes against both original and mutant. For example,
  changing `result < floor ? floor : result` to `<=` at equality still returns
  `floor` from both branches.
- Generated code, hypothetical future impact, impossible values, duplicate
  syntax variants, logging or formatting unrelated to the public contract, and
  standalone auto-properties or trivial wrappers/predicates unless named.

No direct assertion is not proof of no coverage. Trace relevant tests through
their public callers before deciding whether no test reaches an outcome or
existing tests reach it but miss the change.

## 4. Rank and classify

Account for each outcome before selecting candidates or a verdict. Mark an
outcome **Unassessed** if missing code, tests, or assertion semantics prevent
classification; state what is missing. One killed attempt, exception type,
switch arm, or compound input does not clear its siblings. Rank security
denials, financial outcomes, errors, and state changes
first; next wholly unasserted outcomes, weakly asserted boundaries/exact
values, then alternate variants of already-asserted behavior.

| Result | Meaning |
|---|---|
| **Likely killed** | An existing assertion would detect the changed observation. This is inferred, not an executed kill. |
| **Candidate survivor (unverified)** | The edit changes a public observation that appears unasserted. It was not executed. |
| **No coverage** | No test reaches the public outcome, as established by tracing the relevant tests. Missing evidence is not proof of no coverage. |
| **Equivalent** | No public observation changes; omit from findings. |
| **Unassessed** | Missing evidence prevents classification. Disclose the affected outcome and blocker separately from proven gaps. |

Use **Strong** when core branches and primary boundaries are protected and only
a few validation/default variants remain. Lead with Strong and name the
protected boundaries or paired assertions before listing minor gaps. Use
**Mixed** when meaningful coverage exists but an important partition is
unprotected, and **Weak** when important outcomes are broadly unprotected.
A handful of validation gaps does not force Mixed unless validation is the
named risk or those gaps threaten security, data, or another critical contract.

Withhold **Strong/Mixed/Weak** if there are no eligible public outcomes or
missing evidence could change the verdict. State the empty scope or the
missing evidence, and still report any supported findings.

Stop when existing assertions would kill remaining candidates or no credible
public survivor remains. Do not enumerate equivalent operator edits to fill
the report or derive a mutation score from source reasoning.

## Output contract

For a focused or small review:

1. Give a one-line **Strong**, **Mixed**, or **Weak** verdict and reason when
   supported; otherwise state why it is withheld. For Strong, give one short
   strengths sentence before listing gaps.
2. Give one compact row per actionable **Candidate survivor (unverified)** or
   **No coverage** outcome. Apply the outcome allowlist and observable-change
   filter first. Include every high-risk gap and combine only related
   low-risk variants. Give a distinguishing witness for a candidate survivor;
   for no coverage, give an input or sequence that reaches the missing outcome
   and its expected observation without inventing a mutation. Give the
   smallest test for each gap; for error paths, name the invalid input and
   expected error.
3. For Mixed or Weak, add one short strengths sentence naming behavior the
   tests protect. Mention exclusions only when material to the requested scope.

| Risk | Public outcome | Change | Result/evidence | Smallest test |
|---|---|---|---|---|

For an exhaustive static audit, group by risk and separate inferred likely
kills and unverified candidates from no-coverage and equivalent inventory
counts. Never report a source-only kill percentage or an executed result.
Do not repeat the table in prose or list discarded variants.

## Validation

- Check every high-risk public entry-point branch and accepted error type in
  scope; neither allow nor read proves deny or write, and null does not prove
  empty or whitespace when the public outcomes differ.
- Cross-check exact amounts and boundaries against unmodified source or an
  existing exact assertion. If a number cannot be established, state the
  behavioral relation; do not invent a value.
- Use language-specific observables (for example, Rust `?` versus panic and
  C# exception type or guard acceptance). Do not label a result high-risk
  merely because it appears unasserted.
- Keep static limitations explicit. Exclude trivial, generated, equivalent,
  unrelated, or redundant recommendations. Point to existing protections
  instead of suggesting another test of the same behavior.
