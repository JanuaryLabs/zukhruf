# A run's facts are a core and the parts that its runner knows

Tests changed on 2026-12-30 (#11984): `run-log.test.ts` no longer holds the tests of a build in the info of a log, of the build of each log of a pair, and of the refusal of a reused build that holds a time. `build.test.ts` still shows a built and a reused run, and refuses a reused build that holds a time.

Status: Accepted 2026-12-11 (backlog #7167).

Decision-makers: Ezz, on run-level parts by intersection, the part `{ build: Call }`, the `Build` section and what is left out ("Yes, as mapped", 2026-12-11); the zukhruf session 8b119a24, on the types from the evidence below.

`RunInfo` is `{ id, label, createdAt }` (`src/scoring/run-log.ts`), and every cost and latency of a run lives on the call of a sample ([ADR 0012](./0012-a-sample-is-a-core-and-the-parts-that-its-runner-knows.md)). A run cannot record work that it did once, before its samples, such as embedding the corpus into an index.

The one host that needs it, the memory-curator eval of agent-plugin, writes its corpus build time to a side file, `data/costs/<id>.json`, as `corpusEmbedMs` (`skills/memory-curator/eval/run.ts:206-242`), and no report reads it. When a configuration reuses an index that an earlier run built, it writes `corpusEmbedMs: 0`: the #7167 triage counted 13 of 24 cost records at 0, and the host's checkout on this machine holds 6 of 12 at 0 (2026-12-11). A 0 there means "reused", not "took no time", and a reader of the file cannot tell the two apart. The first run of that eval (agent-plugin #7435, 2026-12-07) read the build time of each configuration to choose an embedder: bge-small 160 s, EmbeddingGemma 2 q4 876 s, Qwen3-Embedding-0.6B q8 1308 s on a 32-core box.

## Decision

A run's facts are a core that every runner knows, and a runner adds the parts that it knows of its run by intersection, as ADR 0012 adds the parts of a sample. A building block that reads a part of a run takes only a log whose run has it.

1. **`RunLog` and `RunPair` get a fourth parameter, `Info`.** `RunLog<out Answer, out C extends Weighted, out Part = unknown, out Info = unknown>` keeps `readonly info: RunInfo & Info`, and its constructor takes `(info: RunInfo & Info, samples)`. `RunPair` takes the same `Info` and gives it to both logs. A log built with `{ id, label, createdAt }` has `Info` `unknown`, so every caller compiles unchanged. `Info` is covariant, as `Part` is: a log with more parts of its run is a log with fewer.
2. **The part of a run that built something once is `{ readonly build: Call }`.** It reuses the `Call` of ADR 0012: `{ replayed: false; latencyMs }` for a build of this run, with its time, and `{ replayed: true }` for a build reused from a cache, with no time of its own, so there is no 0 to misread. A reused build names `latencyMs` as `never`, so `{ replayed: cached, latencyMs }` with a boolean `cached` is refused, as it is for a call. The core exports no alias for the part, as it exports none for `{ readonly call: ModelCall }`.
3. **`Build` of `./report` shows each run's build.** It takes one log or more, each with a build, `readonly [RunLog<Answer, C, unknown, { readonly build: Call }>, ...]`; a log with no build does not type-check. Its table has a row for each run, in the order given: the run's label and its build time, as `Latency` writes a time (ms under a second, else seconds; ADR 0017), or "reused". Its claim says how many runs built and in what span of time, and how many reused their build, with each count through `count`, such as "2 of 3 runs built, in 160.00 s to 876.00 s; 1 reused its build" (report ADR 0002).

```ts
type RunInfo = { id: string; label: string; createdAt: Date };

class RunLog<
  out Answer,
  out C extends Weighted,
  out Part = unknown,
  out Info = unknown,
> {
  constructor(
    info: RunInfo & Info,
    samples: Iterable<Sample<Answer, C> & Part>,
  );
  readonly info: RunInfo & Info;
}
class RunPair<
  out Answer,
  out C extends Weighted,
  out Part = unknown,
  out Info = unknown,
> {
  readonly baseline: RunLog<Answer, C, Part, Info>;
  readonly change: RunLog<Answer, C, Part, Info>;
}
class Build<Answer, C extends Weighted> {
  constructor(
    logs: readonly [
      RunLog<Answer, C, unknown, { readonly build: Call }>,
      ...RunLog<Answer, C, unknown, { readonly build: Call }>[],
    ],
  );
}
```

Each illegal state and the type that removes it:

| Illegal state                              | Before                                     | Now                                                                                |
| ------------------------------------------ | ------------------------------------------ | ---------------------------------------------------------------------------------- |
| A reused build reads as a build of no time | `corpusEmbedMs: 0` in a side file          | `{ replayed: true }` has no time                                                   |
| A reused build holds a time                | (a number beside any flag)                 | The reused `Call` names `latencyMs` as `never`                                     |
| A run of no build claims one               | (a required field would need filler)       | The core has no build; a runner that built adds `{ build: Call }`                  |
| `Build` reads a log with no build          | (an optional field needs a run-time check) | Its parameter is a log whose `Info` has `build`, so such a log does not type-check |

## The leaders

The leaders keep a time of the run on the record of the run, and ann-benchmarks keeps the build of an index apart from the search, which is the fact this host needs:

- ann-benchmarks keeps `build_time` and `index_size` for each run, apart from the search time of its queries (`ann_benchmarks/runner.py:186-194`, `:233-234`). The part takes its name from `build_time`.
- MTEB keeps `evaluation_time` on its `TaskResult`.
- lm-evaluation-harness writes `total_evaluation_time_seconds` in its results.
- Inspect AI keeps the times of a run in its `EvalStats`.
- promptfoo keeps `durationMs` in its `EvaluateStats`.

These were read by the #7167 triage (session 8b119a24, 2026-12-11), not again for this record.

## Considered and left out

- **Size on disk and parameters.** They are facts of the model, not of a run: MTEB keeps them on `ModelMeta`. A host that compares models describes its models.
- **Peak RAM.** No runner measures it for the build alone: the memory-curator eval loads every model in one process, so its `processPeakRssMb` is the peak of the process so far. No leader (MTEB, lm-evaluation-harness, Inspect AI, promptfoo, MLPerf) records a measured peak RSS in its results.
- **Load time.** No host needed it.
- **The size of the index.** ann-benchmarks' `index_size` can join `build` when a runner measures it.
- **A field `build?: Call` on `RunInfo`.** Every run that built nothing would carry the field's absence, and `Build` would have to refuse a log without it at run time; a part is added only by the runner that has it.
- **A side file of the host, as today.** No building block reads it, and a 0 cannot say "reused".

## Consequences

- Every caller of `RunLog` and `RunPair` compiles unchanged: `Info` is `unknown` when a runner adds no part.
- A part of a run (a build, a later index size) is a new type that a runner intersects, and the building block that reads it names it in its parameter. The core does not change.
- After the release, the memory-curator eval of agent-plugin moves `corpusEmbedMs` from `data/costs/<id>.json` into `info.build`, with `{ replayed: true }` for a reused index, and shows `Build`.

## Confirmation

- `src/scoring/run-log.test.ts`: a log keeps its build in its info, built or reused; a run pair keeps the build of each of its logs, and the type checker reads `pair.baseline.info.build` and `pair.change.info.build`; a log refuses a reused build that holds a time, also with a boolean `replayed` (`@ts-expect-error`).
- `src/report/build.test.ts`: the table shows a built run's time and a reused run as "reused", in the order given; the claims, with counts of 1,000 or more written with a separator; `Build` refuses a log with no build and a log whose reused build holds a time (`@ts-expect-error`), and takes a log with a build whatever the parts of its samples.
- A probe of the session 8b119a24 (2026-12-11, write-test's `mutate.mjs`, TypeScript 7.0.2): without the `out` annotation on `Info`, `Build` still refuses a log with no build, so TypeScript measures `Info` right on its own; the annotation is kept so that a field that takes an `Info` in, such as `readonly accepts: (info: Info) => void`, does not compile (TS2636 in a probe of the same session; a method's parameter is bivariant and passes).
