# A host composes a page of sections, and each section is built from its input

Status update (2026-12-14, #8183): `Cost` takes one run or more whose samples each list their paid model calls, and shows one row per run ([core ADR 0018](../0018-the-cost-of-runs-is-one-row-per-run-and-a-sample-lists-its-paid-model-calls-beside-its-own-call.md)).

Status update (2026-12-13, #8093): `Latency` takes one run or more, and `Throughput` takes one run or more that each name their wall time ([core ADR 0017](../0017-the-speed-of-runs-is-their-build-their-latency-at-p50-p95-and-p99-and-their-throughput-one-row-per-run.md)).

Status update (2026-12-08, #7630): `CostAndLatency` is split into `Latency`, which takes a `RunLog` of calls, and `Cost`, which takes a `RunLog` of model calls, since a building block reads exactly the part it needs ([core ADR 0012](../0012-a-sample-is-a-core-and-the-parts-that-its-runner-knows.md)). Where this ADR names `CostAndLatency`, read those two.

Status: accepted (Ezz, 2026-11-27, #6108: "By input", then "Compose a Page"). `Page` is built in `src/report/page.ts` (7043d988), and these building blocks with it: `Summary`, `Slices`, `RepeatSpread`, `ValidityGap`, `CostAndLatency`, `Verdicts`, `TestsMoved` and `Trend` of `./report`, and `FieldErrors` and `FieldDiff` (of a `RunLog` and of a `RunPair`) of `./structured`.

## Context

Ezz chose ten kinds of view for evals of structured answers (docs/report.md, "The building blocks"). Each kind reads one run, two runs on the same tests, or many runs. When a view can be built depends on that input, not on the view: a summary can be built when its run ends, a verdict only when both runs exist. Ezz: "it depends on the reporter".

The paper first had three fixed reports, `RunReport.from`, `PairReport.from` and `TrendReport.from`, each with one options bag that chose its sections. That is a Facade: it hides which parts a page has. Ezz asked why the paper used static factories, and ruled for building blocks that the host composes.

## Decision

1. **Each kind is a building block: a class built with `new` from its input**, which gives a `Section` (core ADR 0008). `Summary`, `ValidityGap`, `Slices`, `RepeatSpread`, `CostAndLatency` and the `FieldErrors` of `./structured` take a `RunLog`. `Verdicts` and `TestsMoved` take a `RunPair`. `FieldDiff` takes a `RunLog` or a `RunPair`. `Trend` takes two runs or more, as a tuple type.
2. **`new Page(title, sections)` is the composite**, in `./report`. The host lists the sections at the call site and sees each one (Composite).
3. **The input sets when a block can be built, and the host builds it.** A page of a `RunLog` at the end of a run (promptfoo's `afterAll`); a page of a `RunPair` when both runs exist; a trend when asked. The package has no trigger of its own.
4. **No static factory.** Each part is built in memory and at once. `@zukhruf/mteb/report` has `Report.from` because it reads files, and a constructor cannot be async; no part here reads a file.

## Consequences

- A host that wants one view builds a page with one section.
- A page of more than two runs side by side is a later building block.
