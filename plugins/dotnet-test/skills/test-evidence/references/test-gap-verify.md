# Test Gap Verification (executing mode)

Answer one question: **which caller-visible production behaviors could change
without an existing test failing?** Mutation reasoning is a probe, not the goal.
Inventory public outcomes first, then verify only credible gaps.

This workflow applies only when the user explicitly asked to **verify surviving
mutations**, run an **exhaustive mutation audit**, or **close verified gaps with
tests** (gap closing first verifies candidate survivors by temporary mutation,
then writes tests). A source-only "would tests catch this?" review is read-only
static gap analysis owned by `test-review`; per-test grading composition
is also owned there. Neither authorizes the baseline, mutation, or edit steps
below.

## Side-effect gates

| Action | Allowed when |
|---|---|
| Inventory and static classification | Always (read-only) |
| Baseline test run | Verification, exhaustive audit, or gap closing was requested |
| Temporary mutation of production source | The user explicitly requested survivor verification, an exhaustive mutation audit, or gap closing (to verify candidate survivors before writing tests); snapshot and restore every mutated file per Step 6, and confirm the pre-mutation source/test baseline |
| Adding or editing tests | Gap closing was explicitly requested, only for verified **Survived** mutations or demonstrated **No coverage** outcomes (unreached public outcomes proven statically from source) |
| Editing production code | Never, unless separately requested; mutations are always temporary |

## Decision flow

### 1. Set scope

Discover production and test files from manifests and file types. After a narrow
search misses, inspect the current directory broadly before asking for paths.

| Request | Action |
|---|---|
| One component or named risk | Inventory every high-risk public outcome in scope; mutate production source only when the gates above authorize it |
| Explicit survivor verification | Inventory all requested outcomes; execute one representative observable candidate for each distinct high-risk outcome under verification (default cap of 5; see Step 3), then classify the result using Step 6 |
| Explicit exhaustive audit | Read [mutation-catalog.md](mutation-catalog.md) and classify all meaningful candidates; no default cap |
| Unfamiliar language mutation operators | Read [mutation-catalog.md](mutation-catalog.md) for the operators only; it does not authorize execution |
| Explicit gap closing in a partial suite | Verify any in-scope candidate survivors (default cap of 5), then add tests only for verified survivors or statically demonstrated **No coverage** outcomes |
| Advisory, no execution requested | Stop; hand off to `test-review` for static gap analysis |
| Create a new suite | Stop and use `test-authoring` |

When the request names a risk, turn it into a one-line public-outcome allowlist
before reading code. An outcome is not in scope merely because the same method writes it.
For `money math`, allow computed or returned amounts, rates, tier/boundary
choice, percentage base/order, floors/caps, and rounding; exclude non-monetary
state predicates (including derived booleans), identity, and formatting. Private
code is in scope only to trace an allowed outcome.

Do not expand a focused request into a repository audit, plan artifact, or
dashboard. Use source and tests directly for familiar frameworks. When discovery
or assertion semantics are unclear, use the pinned framework's documented APIs
and the rules here; `test-review` language references are an optional aid.

### 2. Establish one baseline

A baseline is required before any mutation. If using an isolated copy, prepare
it per Step 6, item 0 before running the baseline. Run the narrowest existing test
command once, using the project manifest or repository instructions. For routine
.NET verification, use the repository command or `dotnet test` where valid;
load `dotnet-test-runner` for non-obvious command selection, such as an
unclear Microsoft.Testing.Platform invocation.
Confirm tests executed: exit 0 with build-only output is not green. If that one
attempt cannot run the suite, do not troubleshoot the runner or try alternate
commands; apply no mutations, continue statically, and label all candidates
**unverified**. Do not infer a project-configuration cause from missing output;
name a cause only when the command reports it.

Missing runner output limits only claims of empirical mutation survival. It does
not make source-proven facts tentative: a public outcome with no reaching test
is still **No coverage**, and an exact expected value derived from the
unmodified implementation is still actionable. State the baseline limitation
once, then give the static source/assertion conclusion directly instead of
hedging every row.

Apply mutations only for explicit verification, an exhaustive audit, or closing
gaps with tests (which verifies candidates first). Source-to-assertion mapping
is sufficient evidence for **No coverage** and **Candidate survivor
(unverified)**; trace or run the unmodified code once only when an original
value is unclear.

Any focused mutation budget limits execution, not discovery. Keep every
distinct unasserted public outcome in the inventory.

### 3. Inventory public outcomes

For each public entry point, map:

- input partitions: classifier arms, compound conditions, invalid and
  nearest-valid guard boundaries, and default cases;
- each independent observation: returned field/variant, exception type,
  invalid-input acceptance, public state transition, or external side effect;
- private-helper composition, constants/rates, rounding, retries, cancellation,
  and error propagation as observed through the public caller.

Use `public input/sequence -> expected outcome -> existing assertion -> gap`.
One asserted return field does not cover another. One allowed result does not
cover its denial.

**Money math:** inventory the no-op path, every rate/tier and exact boundary,
operation order, percentage base or composition, floor/cap, and rounding. Trace
private helpers through the public result. A test asserting only a broad range
does not pin any exact amount. For each actionable money row, derive one witness
input and its exact original result through the complete call chain; do not
recommend a generic "assert the exact amount" without supplying that amount.

**Ordered guards and retries:** inventory `invalid below minimum | first valid |
last allowed or retryable | first blocked | later blocked`. For an upper guard
such as `value >= limit`, use `limit - 1`, `limit`, and `limit + 1`; the last
witness exposes narrowing to `value == limit`. Inventory every accepted and
rejected error class. When type matching is polymorphic, include a representative
derived accepted type that would expose exact-runtime-type narrowing. A test at
the first blocked value does not protect the last allowed or later blocked value.

**Authorization:** enumerate each relevant identity/role, resource class, and
action from the caller's view. Untested `false`, forbidden, and unchanged-role
outcomes are first-class security gaps. Do not analyze variants of an allowed
path while a denial outcome remains uninventoried. Check each public surface:

- permission-returning APIs: every distinct role/resource class and every
  returned capability independently;
- action-dispatch APIs: each read/write/delete-style action branch, especially
  paths that must return denial;
- role/state transitions: accepted, rejected, invalid, null, and empty inputs,
  including outcomes that must leave state unchanged.

Prioritize unasserted public outcomes over alternate variants of partially
covered helpers. Report statically proven **No coverage** without mutating.
For focused verification, execute one representative candidate per distinct
high-risk outcome, up to a default cap of **5 mutations**. When more than five
eligible candidates remain, execute the five with the highest caller-visible
risk (Step 5 ranking) and
report each remaining unexecuted high-risk outcome as **Candidate survivor
(unverified)** (or **No coverage** when no test reaches it), unless the user
requests exhaustive verification or states a different cap.

**Completeness checkpoint:** before selecting findings, explicitly account for
every independent mode/flag, both zero and negative for a `<= 0` guard, every
accepted exception class, and a representative derived accepted exception when
matching is polymorphic. For a removed guard, trace the fallthrough: matching the
exception type alone does not establish equivalence if contractually relevant
exception metadata, public state, or side effects differ.

### 4. Admit only observable candidates

First trace each mutation statically against every existing asserted input or
sequence with all arguments fixed. Classify it as **Likely killed** only if an
existing assertion observes the changed return, exception, state, or side
effect. A dedicated single-purpose test is unnecessary.

For mutation candidates, choose a witness before execution or reporting and
state `witness -> original observation -> mutant observation`. Admit a candidate
only when the last two differ publicly after tracing the full call chain;
otherwise choose a distinguishing witness or drop the candidate. For a
**Survived** result, reuse the witness in the smallest test.

Exclude:

- edits that require inserting or reordering statements rather than changing or
  removing an existing expression, condition, constant, return, or side effect;
- edits that do not compile, including removal of a declaration whose value is
  still referenced;
- overflow behavior, exception message/`ParamName` metadata, or other semantics
  not established by the current contract, source intent, or tests;
- a removed guard or short-circuit that falls through to the same result,
  exception, state, and side effects;
- private representation changes that every public input sequence observes
  identically, even if the suite stays green;
- a mutation whose proposed test passes against both original and mutant;
- boundary edits that return the same value on the distinguishing input; for
  example, changing `result < floor ? floor : result` to `<=` is equivalent at
  equality because both branches return `floor`;
- a standalone auto-property, record/data holder, or trivial single-line
  forwarding wrapper or predicate with no branching, validation, calculation, or
  side-effect logic, unless the user names it;
- logging-only or formatting-only changes, unless logging or formatting is an
  explicit caller-visible contract (for example, a required message format or
  audit entry the user or requirements identify);
- generated, designer, or migration output, hypothetical future impact,
  impossible values under the domain, redundant defensive checks whose removal
  cannot affect any public behavior, and duplicate syntax variants.

Missing direct assertions do not prove **No coverage**: first trace existing
assertions through public callers and shared branches. An observable change
that appears unasserted is a **Candidate survivor (unverified)**, not an
executed **Survived** result.

### 5. Rank and classify

Rank: (1) security denials, financial outcomes, errors, and state changes;
(2) wholly unasserted public outcomes; (3) boundaries or exact values reached by
weak assertions; (4) alternate variants of already-asserted behavior.

Finish the inventory before selecting mutations or a verdict. One killed
attempt, exception type, or switch arm does not clear its siblings.

Choose the verdict from the completed inventory:

- **Strong** when core branches and primary boundaries are protected and only a
  few validation or default-case variants remain;
- **Mixed** when meaningful coverage exists but at least one important outcome
  partition is unprotected;
- **Weak** when important outcomes are broadly unprotected.

A handful of validation gaps does not make an otherwise broad suite **Mixed**
unless validation is the named risk or the gaps threaten security, data, or
other contract-critical behavior.

Stop when existing assertions kill the remaining candidates or no credible
public survivor remains. Do not mutate every operator merely to fill a report or
calculate a score.

| Result | Meaning |
|---|---|
| **Likely killed** | An existing assertion observes the changed outcome |
| **Candidate survivor (unverified)** | Observable change appears unasserted; not executed or execution was inconclusive |
| **Killed** | Exact observable mutation executed and a relevant assertion failed |
| **Survived** | Exact observable mutation executed and tests stayed green |
| **No coverage** | No test reaches the public outcome; report the missing branch without inventing a survivor |
| **Equivalent** | No public observation changes; omit from findings |

Use the execution budget and unexecuted dispositions in Step 3. Do not stop
after the first one or two verifications if another high-risk guard, action
branch, error class, or denial still needs verification and is within budget.

### 6. Verify without creating false positives

0. Prefer running every mutation in an owned isolated copy of the project (a
   scratch copy or detached worktree you create and remove afterwards) so the
   user's files are never modified. Mutate in place only with exclusive ownership
   of the file for the whole verification; if anyone else may edit it, use an
   isolated copy. The copy must match the exact working-tree state of every input
   the selected build and test command uses: source, tests, fixtures, and
   configuration such as `.runsettings`, `Directory.Build.*`, and imported MSBuild
   files, including uncommitted edits and untracked files; a fresh detached
   worktree does not carry those over. If parity cannot be established, do not
   execute: continue statically and label the candidates **unverified**. Run the single Step 2 baseline in the
   copy, not the original tree. Require that tests ran and the baseline passed
   before mutating. Before the first mutation of each file, record
   `git status --short -- <file>` if it is in the user's
   working tree. Save its exact bytes outside the repository in a location you
   own and record their SHA-256 hash, even when working in an isolated copy.
   Never mutate over uncommitted edits without that snapshot.
1. Apply one candidate and confirm the diff contains only the intended change.
   Record the SHA-256 of the mutated file as the mutant hash.
2. Run the narrowest covering test and confirm tests executed: green means
   **Survived**; a failure at a relevant assertion means **Killed**, for that
   edit only. Build, discovery, infrastructure, or unrelated failures leave
   the candidate **unverified**, not Killed.
3. Restore the saved bytes immediately after the run. For an in-place mutation,
   first confirm the on-disk file's SHA-256 matches the recorded mutant hash.
   If you cannot verify a match, stop without restoring. Keep the saved snapshot
   and report the conflict with the file path, expected mutant hash, on-disk
   hash if available, and snapshot location. After restoring, verify the
   restored file's SHA-256 matches the snapshot hash.
   Never use `git checkout`, `git restore`, or `git stash` on a file that had
   uncommitted changes before the mutation, and do not substitute those commands
   for snapshot restoration on clean files. Confirm source and tests match the
   pre-mutation baseline, including any pre-existing edits.
4. After a green run, re-check the public counterfactual. Execution proves the
   suite missed the edit, not that the edit changes behavior; drop inert or
   unobservable mutants.

Never leave mutations in the workspace unless the restore-conflict rule above
requires you to stop. Before reporting results, reconcile every
unasserted high-risk outcome as **Survived**, **Candidate survivor
(unverified)**, **No coverage**, or omitted **Equivalent**. Stop when no credible
public gap remains; do not fill a report with internal details or calculate a
score unless the user requested an exhaustive audit.

### 7. Close gaps only when requested

1. Add focused tests only for executed **Survived** mutations or demonstrated
   **No coverage** behavior (a public outcome no test reaches, proven statically
   from source). Candidates left **Candidate survivor (unverified)** by the
   mutation cap get no test; report them and offer to raise the cap.
2. Cover every distinct gap in the requested scope before adding tests
   for alternate variants of an already-covered behavior.
3. Before editing, create a gap-to-test checklist. Before stopping, map every
   verified survivor and every demonstrated **No coverage** outcome to an added
   test, and every added test back to one of them; a passing final suite alone
   does not prove completeness.
4. Preserve production code and existing tests when requested.
5. Prefer one behavior-focused test that kills related mutations over one test
   per syntax change.
6. For a **Survived** mutation, re-apply it and prove the new test kills it,
   then restore the source per Step 6 and run the narrow suite cleanly. For a
   **No coverage** outcome, show that the new test reaches the outcome and passes
   against the unmodified source.
7. If the fixture or repository supplies a canonical mutation verifier, run
   that exact command after the tests are added and cite its successful result.
   Hand-created substitute mutations, a broad green suite, or a test-count
   increase do not replace the supplied oracle. Once every verified survivor
   and demonstrated **No coverage** outcome in scope maps to a focused test and
   the canonical verifier passes, stop; extra tests are not an advantage.
8. When the request requires existing source or test files to remain unchanged,
   compare each protected file byte-for-byte with its pre-edit snapshot and
   report that evidence. Before adding a test, prove its witness differs from
   every existing case on the relevant branch, boundary, or rounded result so a
   nominally new test does not duplicate existing coverage.

## Output contract

Scale the response to the request.

For focused or small analysis, return:

1. A one-line verdict: **Strong**, **Mixed**, or **Weak**, with the reason.
2. For a **Strong** suite, one short strengths sentence naming the concrete
   protected boundaries, guards, or paired observations that justify the verdict.
3. One compact row per actionable **Survived**, **Candidate survivor
   (unverified)**, or **No coverage** outcome. Before adding a row, apply the
   outcome allowlist when the request names a risk, then apply the
   observable-candidate rules; omit any candidate that fails either filter.
   Include every high-risk outcome, use one row per distinct public outcome, and
   consolidate only related low-risk variants:

   | Risk | Public outcome | Change | Result/evidence | Smallest test |
   |---|---|---|---|---|

   For **Survived**, give the distinguishing witness. For **No coverage**, give
   an input or sequence that reaches the uncovered outcome. Both need a concrete
   smallest test (naming an invalid input and the expected error/result for
   error-path gaps). For **Candidate survivor (unverified)**, give the
   distinguishing witness and put `Verify first` in the Smallest test column;
   do not recommend or add a test for that row.

4. For a **Mixed** or **Weak** suite, one short strengths sentence naming
   important killed behavior.
5. When the request names exclusions, one short scope sentence naming the
   generated, trivial, or unrelated code intentionally skipped.

Do not repeat the table in prose or report discarded mutants, tool chronology,
or in-flight reasoning.

For an exhaustive audit, separate executed **Killed / Survived** counts from
static **Likely killed / Candidate survivor (unverified)** classifications and
**No coverage / Equivalent** inventory counts. Never include static reasoning
in an empirical killed/total ratio. Group findings by risk.

For test additions, name the tests added, the verified mutations they kill, and
the successful final command.

## Reliability rules

- A passing test that does not assert the changed outcome does not kill a
  mutation.
- Coverage is per behavior partition. One switch/ternary arm or compound input
  does not prove siblings: allow does not prove deny; read does not prove write;
  null does not prove empty or whitespace when those inputs have different
  caller-visible outcomes. A kill clears only the edit and path that ran.
- Private helpers reached through a public method remain in scope.
- Error semantics are language-specific: in Rust, `?` propagation versus panic
  is observable behavior; in C#, exception type and whether an input guard
  accepts or rejects a value are observable behavior.
- Cross-check every exact amount or boundary result against the unmodified
  implementation or an existing exact assertion. If it cannot be checked,
  state the behavioral relation without inventing a number.
- Do not label a finding high-risk merely because a mutation survived.
- Never recommend a redundant test for behavior the existing suite already
  protects.

## Validation

- [ ] Scope stayed proportional to the request
- [ ] The original suite passed, or static-only limits are explicit
- [ ] Every high-risk public outcome in scope was inventoried
- [ ] Original and mutant have different caller-visible observations
- [ ] Every outcome labeled **Survived** was executed; unexecuted candidates use
      **Candidate survivor (unverified)**
- [ ] Every temporary mutation was reverted and each mutated file matches its
      pre-mutation snapshot byte-for-byte
- [ ] Initial focused verification stayed within the default cap of 5 distinct
      candidates unless exhaustive verification or another cap was requested
- [ ] Findings exclude trivial, generated, and equivalent changes
- [ ] Recommendations and added tests target only verified survivors or
      demonstrated **No coverage** outcomes
- [ ] Every public entry-point branch and each accepted exception type in scope
      is explicitly accounted for
- [ ] A supplied canonical mutation verifier was run and reported, not replaced
      with an ad-hoc proxy
