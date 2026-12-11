# Mutation Candidate Catalog

Read this reference only for an explicitly exhaustive audit or when a language's
mutation semantics are unfamiliar, or for the applicable categories in
[per-test read-only composition](per-test-read-only.md). Use these changes as
mental probes. Do not apply a change or run code.

## Candidate categories

| Category | Typical changes | Relevant observations |
|---|---|---|
| Boundary | `<` ↔ `<=`, `>` ↔ `>=`, zero/one, first/last index | Exact value at and immediately around the boundary |
| Boolean/logic | `&&` ↔ &#124;&#124;, negate/remove one condition, `true` ↔ `false` | Each condition independently changes asserted behavior |
| Return value | value ↔ default/empty/null, true ↔ false, count ±1 | The returned value or downstream state |
| Error/guard | remove guard, change exception/error type, swallow propagation | Invalid input and exact observable error semantics |
| Arithmetic | `+` ↔ `-`, `*` ↔ `/`, sign flip, increment ↔ decrement | Exact calculated result, not only a broad range |
| Collection | empty/non-empty, omit first/last item, order reversal | Contents, count, and order where relevant |
| State transition | skip assignment, retain old state, alter an existing update | Changed caller-visible result or state |

## Language-specific error candidates

| Language family | Meaningful candidates |
|---|---|
| C#/.NET | Remove null/range guards; change exception type; replace `??` fallback; change null-conditional access; return `default`; alter async cancellation/error propagation |
| Rust | Replace `?` with `unwrap()`/`expect()`; swap `Ok`/`Err` or `Some`/`None`; remove `if let`/`match` arm; change inclusive range; alter error mapping |
| Go | Remove or swallow a meaningful `err` branch; change wrapped error; alter `(value, err)` result. Do not flag a bare idiomatic passthrough unless behavior changes |
| Python | Remove `raise`; change exception type; replace `None` fallback; alter truthiness/boundary checks |
| TypeScript/JavaScript | Remove rejected-promise/error path; alter nullish coalescing; confuse truthiness with exact value; skip awaited behavior |
| Java/Kotlin | Remove validation/exception; change nullable/default handling; alter collection or stream predicate |

When framework-specific discovery or assertion APIs are unclear, read only the
matching `lang-<language>.md` in this directory.

## Equivalence and noise filters

Exclude:

- generated/designer/migration output;
- auto-properties, records/data holders, and trivial forwarding methods,
  unless explicitly named in the review scope and the proposed change has a
  distinguishing caller-visible outcome;
- logging-only or formatting-only changes unless the user identifies them as
  contract behavior;
- impossible boundary values under the domain;
- redundant defensive checks whose removal cannot affect any public behavior;
- short-circuit or guard edits that fall through to the same return, exception,
  state, and side effects;
- private representation changes that no current public input sequence can
  distinguish, even when the existing suite stays green;
- multiple syntax variants that exercise the same missing behavior.

## Exhaustive static audit procedure

1. Enumerate meaningful candidates by production behavior, not token/operator.
2. State the public input and different original/mutant observations.
3. Map each candidate to covering tests and relevant assertions.
4. Classify obvious killed/equivalent candidates statically.
5. Recheck that each remaining candidate changes a public observation before
   reporting it as **Candidate survivor (unverified)**.
6. Disclose omitted scope and separate inferred likely kills, unverified
   candidates, no coverage, and equivalent inventory classifications. Never
   turn static classifications into empirical killed/total claims.

For an explicit execution request, hand off to `test-evidence`;
execution and cleanup are outside this review.
