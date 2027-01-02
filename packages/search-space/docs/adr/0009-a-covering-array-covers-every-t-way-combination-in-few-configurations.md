# A covering array covers every t-way combination in few configurations

Status: Accepted 2026-12-15 (backlog #8427).

Decision-makers: Ezz, on the condition that the probe passes. It passed the same day (see Measurement).

This record builds on ADR 0006, ADR 0007 and ADR 0008.

Build note, 2026-12-15: there is a case that one shared column cannot hold. Two levels of different parents can own factors with the same name, and those factors can share a value while only one of those levels owns a child. For example, under `kind: 'a'`, `mode: 'on'` owns `depth`, and under `kind: 'b'`, `mode: 'on'` owns nothing. The value `on` then does not tell whether `depth` exists. In this case, each occurrence gets its own column, and a ban on that name becomes one ban per column. A configuration holds the name in at most one of those columns. The shared column of the Decision stays for every other case. In the split case, `strength` can be at most the number of columns, which is then larger than the number of factor names.

## Context

Bugs and effects often need two or three settings together before they show (Kuhn, Kacker & Lei, _Introduction to Combinatorial Testing_, 2013). The grid tries every combination, and a random sample may miss a pair. A **covering array of strength t** is a set of configurations in which every combination of levels of any t factors appears at least once. With t = 2 it is called pairwise. It needs far fewer configurations than the grid.

Two consumers need this today:

- **agent-plugin `skills/memory-curator/eval/run.ts:62` (`smokeCover`)** builds a covering array of strength 1 by hand: the fewest configurations that use each level at least once.
- **The tokenshare fault grid** has 288 configurations and samples 40 at random (README until cf568f269).

What the tools do (report `search-space-space-vs-design`, lines 28-30, 61-62, 66-69):

- PICT, NIST ACTS and covertable enforce constraints while they build rows. PICT gives the reason: "you cannot simply remove those violating test cases from the result because an offending test case may cover other, possibly valid, pairs" (`pict.md:104`).
- No generator supports nested factors. PICT documents a workaround, the "dummy value technique": the child factor gets an extra `NA` level, plus constraints that tie `NA` to the parent's level (`pict.md:329`).
- On npm, **covertable** 3.4.0 is the maintained generator. It uses the AETG greedy algorithm, supports any strength and mixed levels, and evaluates declarative constraints under three-valued logic while it builds rows. It is Apache-2.0 with 0 dependencies, gets 5,236 downloads a week, and was released 2026-09-13. The other npm generators were last released between 2018 and 2022, or wrap the PICT binary.

## Decision

`coveringArray(space, { strength }): Configuration<F>[]` (`src/designs/covering-array.ts`) returns configurations of the space. Every combination of `strength` levels that a legal configuration can hold appears in at least one of them.

- **Generator.** It uses covertable's `make(factors, { strength, constraints, salt })`. The package does not write its own AETG.
- **Conditional factors use the dummy-value technique.**
  - Each factor that a level owns becomes a column with an extra `NA` level.
  - A constraint ties the column to its parent: the column is not `NA` exactly when the parent holds a level that owns it.
  - When two levels of one factor each own a factor with the same name (ADR 0002), the column holds the union of their levels. A constraint limits each branch to its own levels.
  - The design drops the `NA` columns from each row, and `space.configuration(values)` builds the result.
- **Bans** (ADR 0008) map one-to-one onto covertable's `and`, `in`, `gt`, `gte`, `lt` and `lte`. They apply while rows are built, not afterwards.
- **Ranges** (ADR 0007): a range with a step is finite and becomes its list of values. `coveringArray` refuses a continuous range with `SearchSpaceError`, as `grid` does.
- **`strength`** is a whole number from 1 to the number of factors. `strength: 1` gives the "each level at least once" design that `smokeCover` writes by hand.
- **Determinism.** The same space and strength give the same configurations, so a failed configuration can be found again. If covertable's default order is not stable across runs, the design passes a fixed `salt`.
- **Checked before release.** A test lists every t-way combination that a legal configuration holds and checks that each one appears in the result. The 2026-12-15 probe measures this on a space of the tokenshare shape before the ADR is accepted (Measurement, below).

## Considered options

- **Write AETG or IPOG in the package.** Rejected. covertable is maintained, has no dependencies, and already handles constraints during construction (`types.d.ts:274`).
- **Generate the full grid, then drop banned rows.** Rejected. A dropped row can be the only one that covers a legal pair (PICT `pict.md:104`).
- **The NIST ACTS jar or the PICT binary.** Rejected. ACTS is a Java jar, and its edition with constraints is sent by email. Both would need a process outside Node.
- **Name it `pairwise`.** Rejected. Pairwise is strength 2 only, while the standard term "covering array" covers every strength, including `smokeCover`'s strength 1.

## Measurement

Ezz ran `/tmp/ct-probe/probe.mjs` against covertable 3.4.0 on 2026-12-15. The space has the tokenshare shape: 5 toxics, 3 child factors with `NA`, 4 flat factors and one ban, so the grid holds 156 legal configurations.

| Strength | Rows | Legal t-way combinations | Missing | Illegal rows | Time   |
| -------- | ---- | ------------------------ | ------- | ------------ | ------ |
| 2        | 15   | 175                      | 0       | 0            | 64 ms  |
| 3        | 44   | 710                      | 0       | 0            | 139 ms |

Two runs with the same input gave the same rows (`deterministic: true`).
