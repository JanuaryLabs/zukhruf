# Runs put a design in a random order, with replicates, repeats and blocks

Status: Accepted 2026-12-15 (backlog #8437).

Amended on 2026-12-17 (backlog #8465): each replicate is put in the order of `random.permutation(n)`, a method the structural `Random` gains, as `@zukhruf/random`'s `Generator` has it, instead of the package's own Fisher-Yates through `random.integers`. With the same seed, `runs` gives another order than before.

Decision-makers: Ezz.

This record builds on ADR 0006.

## Context

`docs/design-of-experiments.md:52` gives three jobs to the consumer's harness: random run order, repeated runs, and the same machine and data for every configuration. Every design-of-experiments tool except pyDOE3 puts these jobs on the design instead (report `search-space-doe-designs`, Q1):

- **FrF2** takes `replications = 1, repeat.only = FALSE, randomize = TRUE, seed = NULL, blocks = 1` (`FrF2.R:10-13`). Two other tools take the same arguments: DoE.base's `fac.design` and `oa.design`, and rsm's `ccd`.
- **Replication** has two modes:
  - By default, each replicate is the whole experiment again, randomized on its own (`FrF2.R:892`).
  - With `repeat.only`, each run is measured again at once, back to back (`FrF2.R:894`).
- **Blocks:** randomization happens inside each block (`FrF2.Rd:286-306`).
- **What the tools return:** each run with its standard order, its run order, its replicate and its block (`run.order`, `FrF2.R:1216-1225`).
- **@iyulab/u-doe** (npm) and DoE.base (`rerandomize.design`) order runs in a separate call, after the design is generated.

Two consumers write this by hand today. memory-curator's eval runs configurations in grid order. The tokenshare lab runs a sample once.

## Decision

`runs(configurations, options): Run<F>[]` (`src/designs/runs.ts`) turns the output of any design (`grid`, `sample`, `coveringArray`, `fractional`) into the ordered list of runs to carry out. As with u-doe's `randomize_runs`, ordering is a separate step, so every design gets the same rules.

```ts
type RunsOptions = {
  randomize: Random | false; // FrF2 randomize = TRUE; false keeps standard order
  replicates?: number; // default 1: the whole design again, randomized on its own
  repeats?: number; // default 1: each run measured again at once, back to back
  blocks?: readonly [string, ...string[]]; // default one block; each block runs every configuration
};

type Run<F> = {
  configuration: Configuration<F>;
  order: number; // 0-based position in the run list
  standardOrder: number; // 0-based position in the design's output
  replicate: number; // 0-based
  repeat: number; // 0-based
  block: string;
};
```

- **Order of the list.** The list is built in nested order. The outer loop is the block, in declaration order. Inside each block comes each replicate. Inside each replicate, the design's configurations are shuffled with `random`, or kept in standard order when `randomize` is `false`. Inside the list, each run appears `repeats` times, back to back.
- **Blocks are complete blocks.** Each block, for example one machine or one day, runs every configuration. This is a randomized complete block design, FrF2's `bbreps` case. The doc's own example is "make each machine run every combination". Blocking by confounded interactions (FrF2's power-of-2 `blocks`) needs two-level or prime-power factors, so it does not fit cited categorical levels with conditional factors.
- **Defaults.** `randomize` is required, as `random` is required in ADR 0004. A caller who wants standard order writes `false`, so the choice is visible. `replicates` and `repeats` are whole numbers of at least 1. A violation is a `RangeError`. Block names must be distinct, and a duplicate is a `RangeError`.
- **The record.** `standardOrder` sits beside `order`, as FrF2 keeps `run.no.in.std.order` beside `run.no`. A consumer can then sort its responses back into the design's order.
- `docs/design-of-experiments.md` "What the package does and what you do" moves these three rules to the package. Measuring the response stays the consumer's job.

## Considered options

- **Options on each design (`grid(space, { randomize, replications })`), as FrF2 has them on its call.** Rejected. Five designs would repeat the same four options. u-doe and DoE.base's `rerandomize.design` show the separate step.
- **`randomize` as an optional boolean, plus `random`.** Rejected. A `random` with `randomize: false` would be filler. `Random | false` holds exactly the legal states.
- **Interleave replicates into one fully randomized list.** Rejected. FrF2's default completes one replicate before the next, so an aborted experiment still has whole replicates.
