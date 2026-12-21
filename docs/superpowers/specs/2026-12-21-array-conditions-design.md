# Array paths in expressions

**Why:** a condition step must be able to route on a value inside an array, e.g. go to `swiftcode` when one of
`request.body.parties` has role `ADVISING_BANK`. Until now `[*]` in an expression was accepted on save and failed at runtime.

**Goals**
- `${request.body.parties[*].role} == 'ADVISING_BANK'`: any item.
- `${request.body.parties[role='ADVISING_BANK'].country} == 'ID'`: only the items the filter keeps.
- Works wherever expressions do: condition cases, `condition_expr`, `success_expr`, `EXPR` request checks.

**Semantics**
- `==`, `<`, `<=`, `>`, `>=`, `matches`: true when at least one item satisfies it. `!=`: the exact opposite of `==` (no item equals).
- No items (missing or empty array, or none kept by the filter) count as one `null` for `==` / `!=`; `<`, `>`, `matches`
  skip nulls, so they are false.
- Filter: `[field='text']`, `[field=12]`, `[field=true]`; the field may be nested (`bank.country`). Text is compared exactly.
- An array path must be one side of a comparison, joined with and / or / not. Arithmetic, ternaries, a bare array path
  and array paths on both sides are rejected on save.

**Approaches**
1. Arrays in the expression evaluator (chosen): the syntax people already try; no new operators.
2. Document `matches` on the array's JSON text: works without code, but fragile (nested fields, key order).
3. A separate "array contains" operator: does not support the expression as written, more Studio UI.

**Non-goals:** filters in mapping rules and body templates; several conditions in one filter; operators other than `=` in a filter.

Expressions without array paths are evaluated exactly as before.
