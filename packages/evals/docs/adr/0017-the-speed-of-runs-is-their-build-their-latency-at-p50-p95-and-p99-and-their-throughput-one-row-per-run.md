# The speed of runs is their build, their latency at p50, p95 and p99, and their throughput, one row per run

Tests changed on 2026-12-30 (#11984): `latency.test.ts` and `throughput.test.ts` no longer hold the render of their sections, and `throughput.test.ts` no longer holds the types that refuse a log. The types themselves stay.

Status: Accepted 2026-12-13 (backlog #8093).

Decision-makers: Ezz, on the percentiles of `Latency`: p50, p95 and p99 in place of p50 and p90 (2026-12-13, #8093, "@zukhruf/evals' Latency moves from p50/p90 to p50/p95/p99"); the implementer session of #8093, on the sections and the types from the evidence below.

`Latency` of `./report` showed one run: its answers, its new calls, and their latency at p50 and p90 ([ADR 0012](./0012-a-sample-is-a-core-and-the-parts-that-its-runner-knows.md)). A host that compares the speed of many systems, such as capricious for its search systems (#8093), needs a table with one row per run: the build time ([ADR 0016](./0016-a-runs-facts-are-a-core-and-the-parts-that-its-runner-knows.md)), the latency at p50, p95 and p99, and the queries per second. The leaders of speed beside quality show that table:

- VectorDBBench keeps one `Metric` per run with `load_duration`, `qps`, `serial_latency_p50`, `serial_latency_p95` and `serial_latency_p99` beside `recall` and `ndcg` (`vectordb_bench/metric.py:22-44`). Its `qps` is the answers over the wall time at each concurrency (`count/duration`, `mp_runner.py:238-248`).
- OpenSearch Benchmark writes one entry per task with `throughput` and the `latency` percentiles, and merges `recall@k` into it (`osbenchmark/metrics.py:1649`, `:1872`; `osbenchmark/publisher.py:133-141`).
- ann-benchmarks derives p50, p95, p99 and p99.9 from the time of each query, and keeps `build_time` apart from the search (`ann_benchmarks/plotting/metrics.py:70-96`, `runner.py:186-194`).
- Qdrant's vector-db-benchmark keeps `rps` (the queries over the wall time, at `parallel`), `p95_time` and `p99_time` per run (`client.py:43`, `:68` as the second survey curl'd it).

The majority set of percentiles is p50, p95 and p99. QPS is the queries over the wall time of the search, at the concurrency that the run names (big-ann-benchmarks, VectorDBBench, OpenSearch Benchmark, Qdrant). The two surveys of #8093 read these sources: `~/.claude/scratch/research/query-time-in-retrieval-runs.md` and `~/.claude/scratch/research/speed-record-format-leaders.md`, with the files curl'd beside the second.

## Decision

The speed of runs is three building blocks, each with one row per run, in the order the caller gives: `Build` (ADR 0016), `Latency` and `Throughput`. Each block reads exactly the part that it needs, as ADR 0012 split `CostAndLatency` into `Latency` and `Cost`.

1. **`Latency` takes one run or more, and shows p50, p95 and p99.** Its parameter is `readonly [RunLog<Answer, C, { readonly call: Call }>, ...]`, as `Build` takes its runs. Its table has the columns `run`, `answers`, `new calls`, `latency p50`, `latency p95` and `latency p99`. A run with no new call shows "—". A percentile is `Linear` of `@zukhruf/statistics`, numpy.percentile's default method (linear, Hyndman and Fan's type 7), as before. Its claim of one run names the three percentiles: "2 of 3 answers were new calls; an answer took 1.50 s at the median, 1.95 s at the 95th percentile and 1.99 s at the 99th". Its claim of many runs names the span of their medians and of their 99th percentiles, and the runs that were replayed in full: "An answer took 1.00 s to 3.00 s at the median and 1.00 s to 3.00 s at the 99th percentile across 2 of 3 runs; 1 was replayed in full, so its latency cannot be read" (report ADR 0002). A run with no sample is a `RangeError`.
2. **A run that measured its wall time adds the part `{ readonly wall: { readonly ms: number; readonly concurrency: number } }`** (ADR 0016): the time that the run took for all its samples, and the number of calls it ran at once. The two fields are one part, so a wall time with no concurrency does not type-check. The core exports no alias for the part, as for `{ readonly build: Call }`.
3. **`Throughput` of `./report` shows the answers per second of each run.** It takes `readonly [RunLog<Answer, C, unknown, { readonly wall: … }>, ...]`; a log with no wall time does not type-check. Its table has the columns `run`, `answers`, `concurrency`, `wall time` and `answers/s`, where answers/s is the samples of the run over its wall time in seconds, to one decimal. Its claim names the run with the most answers per second and the run with the fewest, or the one rate when they read the same. A wall time of 0 ms or less, or a concurrency that is not a whole number of 1 or more, is a `RangeError`. It reads the wall time, not the calls: a runner that replayed some answers measured the throughput of its replays too.

```ts
class Latency<Answer, C extends Weighted> {
  constructor(
    logs: readonly [
      RunLog<Answer, C, { readonly call: Call }>,
      ...RunLog<Answer, C, { readonly call: Call }>[],
    ],
  );
}
class Throughput<Answer, C extends Weighted> {
  constructor(
    logs: readonly [
      RunLog<
        Answer,
        C,
        unknown,
        { readonly wall: { readonly ms: number; readonly concurrency: number } }
      >,
      ...RunLog<
        Answer,
        C,
        unknown,
        { readonly wall: { readonly ms: number; readonly concurrency: number } }
      >[],
    ],
  );
}
```

| Before                               | Now                                       |
| ------------------------------------ | ----------------------------------------- |
| `new Latency(log)`                   | `new Latency([log])`                      |
| columns `latency p50`, `latency p90` | `run`, …, `latency p95`, `latency p99`    |
| no answers per second                | `new Throughput([log, …])` of a wall time |

## Considered Options

- **One `Speed` section that reads the build, the calls and the wall time of each run, as VectorDBBench's one record does.** Its parameter would refuse a run with no build, such as each promptfoo run of an LLM eval, or would need a build to be optional and filler for a run that built nothing (ADR 0016, "Considered and left out"). Its percentiles and its build cells would copy `Latency` and `Build`. A host shows the three sections one after the other, and each has a row for each run in the same order.
- **An option of `Latency` for the wall time.** A log with a wall time and a log without one would both pass, and the section would pick its columns by data at run time. ADR 0012 splits a block by the part it reads for this reason.
- **The wall time as a parameter of the section, beside the logs.** The wall time is a fact of the run, as its build is (ADR 0016), so it goes with the run's log and cannot be given to the wrong run.
- **p50 and p90, as before.** micro1 and OpenSearch Benchmark show p90; the majority of the leaders of speed show p95 and p99, and Ezz chose them (2026-12-13).
- **qps as 1 / mean latency, as ann-benchmarks derives it.** It holds only at concurrency 1. The wall time over the answers holds at any concurrency, and the table names the concurrency.

## Consequences

- Each caller of `new Latency(log)` writes `new Latency([log])`. In this repository, only the tests of `Latency` call it. offers-evals `apps/offers/src/report/page.ts:128` calls `new Latency(log)` and changes with the release.
- A time of a cell is written by `duration` of `src/report/data-tables.ts`, shared by `Latency`, `Build` and `Throughput`: in milliseconds to three significant digits under a second (7.91 ms, 850 ms) and in seconds with two decimals from a second up (1.24 s), so a search and a model call read on one page (Ezz, 2026-12-13, #8093). Before, every time was in seconds with two decimals, and a search of 8 ms read "0.01 s". An LLM eval's call under a second now reads in ms.
- capricious (#8093 step 2) builds each run's log with `build: Call`, each sample with `call: Call`, and `wall: { ms, concurrency }` from its run record, and shows `Build`, `Latency` and `Throughput` beside its verdicts.

## Confirmation

- `src/report/latency.test.ts`: p50, p95 and p99 by numpy.percentile's linear method on hand-computed sets (400, 1000, 1200, 3000 and 5000 ms give 1.20 s, 4.60 s and 4.92 s; 1000 to 20000 ms by 1000 give 10.50 s, 19.05 s and 19.81 s); a row for each run in the order given; "—" for a run of replays; the claims of one run and of many; the `RangeError` of a run with no sample; the render; and the types refuse a log with no call and an empty list of runs (`@ts-expect-error`).
- `src/report/throughput.test.ts`: answers/s as the answers over the wall time (300 answers in 2.5 s give 120; 5,000 in 3 s give 1,666.7); the claims; the `RangeError` of a wall time of 0 ms or NaN and of a concurrency of 0 or 1.5; the render; and the types refuse a log with no wall time and a wall time with no concurrency (`@ts-expect-error`).
