# A fractional design is a generalized subset of each branch

Status: Accepted 2026-12-15 (backlog #8438).

Decision-makers: Ezz.

Patent, 2026-12-15. pyDOE3's `gsd` cites US9746850 B2, "Computer-implemented systems and methods for generating generalized fractional designs". It was filed in 2014 and issued in 2017. Its assignee is Sartorius Stedim Data Analytics AB, and Google Patents lists its status as active, with an adjusted expiry of 2036-04-15. Its summary claims a computer-implemented method for "creating a design plan to test a product characteristic", where a product characteristic includes a process or a procedure. The method it describes is GSD: partitions, orthogonal arrays from Latin squares, and joined level sets. Ezz was told this and chose to port GSD anyway, accepting the risk. The alternatives were to pause #8438, or to use the public Rao and Bose orthogonal arrays instead. This record is not legal advice. Builds on ADR 0006 and ADR 0007.

Build note, 2026-12-15: two facts that the Decision did not state.

- **Branches and columns.** A parent factor is a factor with a level that owns factors. In a branch, each parent is fixed at its chosen level, and it is not a GSD column. Each level of a parent is a branch, also a plain level such as `reranker: 'off'`. Every other factor of the branch is a GSD column, in grid order.
- **A branch that pyDOE3 refuses.** pyDOE3's `gsd` builds every complementary design and fails when one of them is empty. So it refuses some branches whose grid is at least `reduction`: for example, levels `[2, 2]` with reduction 4. The first subset is never empty. `fractional` takes such a branch whole. It catches the port's `ReductionTooLargeError` by its type and lets every other error through.

## Context

A fractional factorial design runs a balanced part of the grid. Each level of each factor appears equally often, so the main effects can still be estimated. It suits spaces where a full grid costs too much. Which tools fit (report `search-space-doe-designs`, Q2-Q4):

- **Two-level only:** FrF2, pyDOE3's `fracfact`, `ff2n` and `fracfact_by_res`, Plackett-Burman, and u-doe's `fractional_factorial`. The levels in this package are cited categorical values, often more than two per factor.
- **Mixed levels and categories:**
  - Orthogonal arrays (DoE.base `oa.design`, Taguchi arrays). They fit only when a catalog holds an array with exactly the right level counts.
  - **GSD**, the generalized subset design of pyDOE3's `gsd(levels, reduction)`. It works for any level counts. Measured: `gsd([3,4,6], 4)` gives 18 of 72 runs, and `gsd([2,3,3], 2)` gives 9 of 18 (report probe).
- **Conditional factors:** no classical tool supports them. SMAC flattens the space, deactivates inactive children and removes duplicates, which loses the balance. Goos & Jones (2019) and JMP use D-optimal search.
- **Response surface** designs (CCD, Box-Behnken) need ordered numeric factors on a coded −1/0/+1 scale, so they wait for ranges (ADR 0007).
- **On npm**, no package offers GSD or general orthogonal arrays.

## Decision

`fractional(space, { reduction }): Configuration<F>[]` (`src/designs/fractional.ts`) is a generalized subset design.

- **Per branch.** A branch is one choice of level for every factor that owns factors. Inside one branch, the space is a flat full factorial. The design takes the GSD subset of each branch with the same `reduction` and returns their union. Each branch is balanced, and no branch is skipped.
- **Algorithm.** It is ported from pyDOE3's `gsd` (`doe_gsd.py`, BSD-3-Clause; Surowiec et al., _Analytical Chemistry_ 2017). The port keeps pyDOE3's first subset (`n = 1`), so the same space gives the same result in both tools. The test checks the port against pyDOE3's output for `[3,4,6]` with reduction 4 and `[2,3,3]` with reduction 2. The ported file keeps pyDOE3's copyright notice and BSD-3-Clause text, as the license requires (`LICENSE`, pyDOE3 1.6.2).
- **`reduction`** is a whole number of at least 2. In a branch whose grid is smaller than `reduction`, the design takes the whole branch and does not drop it.
- **Ranges.** Ranges with a step become their lists of values. `fractional` refuses a continuous range, as `grid` does.
- **Bans** (ADR 0008): the design drops a configuration that `contains` rejects. GSD has no constraint form, and this loses balance only where a ban is.
- **Response surface** is out of this ADR. It is filed as a follow-up that waits on ADR 0007.

## Considered options

- **Two-level fractional factorials (FrF2, Plackett-Burman).** Rejected. Most factors here have more or fewer than two cited levels.
- **An orthogonal-array catalog.** Rejected. Most real level counts have no matching array, and the catalog would be data to vendor and keep up to date.
- **Flatten, deactivate and remove duplicates, as SMAC does.** Rejected. Branches lose their balance (report Q3).
- **A D-optimal search.** Rejected for now. It needs a model and an optimizer, and it is closer to adaptive search, which is outside the package.

## Measurement

Balance per branch, measured 2026-12-15 on memory-curator's `recall` space (agent-plugin `skills/memory-curator`). The space has 171,252 configurations, no bans and 152 branches.

| `reduction` | Configurations | Balance                                                                                         |
| ----------- | -------------- | ----------------------------------------------------------------------------------------------- |
| 2           | 85,626         | Exactly half. 142 of 152 branches are balanced. The 10 others are small `reranker: 'off'` ones. |
| 3           | 57,084         | Exactly a third. The large branches are balanced. 70 branches are off by one.                   |
| 4           | 42,814         | Branches with a level count that 4 does not divide are off by a few.                            |

A branch is exactly balanced when `reduction` divides the level count of each of its factors. Otherwise, GSD is only near-balanced, as in pyDOE3. Nothing here goes against the Decision.
