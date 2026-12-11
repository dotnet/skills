# Mutation Candidate Catalog

Read this reference for an exhaustive mutation audit, or when mutation
operators for an unfamiliar language are needed. Reading the catalog does not
authorize the exhaustive execution procedure below; execution follows the gating
in [test-gap-verify.md](test-gap-verify.md).

## Candidate categories

| Category | Typical changes | What a killing test must observe |
|---|---|---|
| Boundary | `<` ↔ `<=`, `>` ↔ `>=`, zero/one, first/last index | Exact value at and immediately around the boundary |
| Boolean/logic | `&&` ↔ &#124;&#124;, negate/remove one condition, `true` ↔ `false` | Each condition independently changes asserted behavior |
| Return value | value ↔ default/empty/null, true ↔ false, count ±1 | The returned value or downstream state |
| Error/guard | remove guard, change exception/error type, swallow propagation | Invalid input and exact observable error semantics |
| Arithmetic | `+` ↔ `-`, `*` ↔ `/`, sign flip, increment ↔ decrement | Exact calculated result, not only a broad range |
| Collection | empty/non-empty, omit first/last item, order reversal | Contents, count, and order where relevant |
| State transition | skip assignment, retain old state, alter an existing update | Both result and resulting state |

## Language-specific error candidates

| Language family | Meaningful candidates |
|---|---|
| C#/.NET | Remove null/range guards; change exception type; replace `??` fallback; change null-conditional access; return `default`; alter async cancellation/error propagation |
| Rust | Replace `?` with `unwrap()`/`expect()`; swap `Ok`/`Err` or `Some`/`None`; remove `if let`/`match` arm; change inclusive range; alter error mapping |
| Go | Remove or swallow a meaningful `err` branch; change wrapped error; alter `(value, err)` result. Do not flag a bare idiomatic passthrough unless behavior changes |
| Python | Remove `raise`; change exception type; replace `None` fallback; alter truthiness/boundary checks |
| TypeScript/JavaScript | Remove rejected-promise/error path; alter nullish coalescing; confuse truthiness with exact value; skip awaited behavior |
| Java/Kotlin | Remove validation/exception; change nullable/default handling; alter collection or stream predicate |

When framework-specific discovery or assertion APIs are unclear, use the pinned
framework's documented APIs; `test-review` carries per-language
assertion and test-marker references if they are available. Never search
installation directories for them.

## Equivalence and noise filters

Apply the observable-candidate rules in Step 4 of the gap workflow, which is
authoritative for all exclusions.

## Exhaustive audit procedure

1. Enumerate meaningful candidates by production behavior, not token/operator.
2. State the public input and different original/mutant observations.
3. Map each candidate to covering tests and relevant assertions.
4. Classify obvious killed/equivalent candidates statically.
5. Execute every candidate that might be reported as Survived.
6. After a green run, re-check that the mutation is publicly observable.
7. Snapshot each file before mutating and restore it after each run per Step 6
   of the gap workflow; confirm the pre-mutation baseline at the end.
8. Separate executed Killed/Survived totals from inferred Likely killed,
   unverified candidates, and equivalent inventory classifications. Never turn
   static classifications into empirical killed/total claims; disclose omitted
   scope.
