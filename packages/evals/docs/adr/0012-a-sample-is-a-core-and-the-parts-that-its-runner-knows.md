# A sample is a core and the parts that its runner knows

Changed 2026-12-25 (#10138): `Facts` is `SampleFacts`, exported by each entry whose declarations use it. The text below keeps the name of its date.

Superseded in part on 2026-12-14 (#8183) for `Cost` and the promptfoo readers. A sample lists the paid model calls it made beside its own call in the part `Calls<K>`, a union in which an answer replayed whole lists only replayed model calls, and `Cost` takes one run or more of `Calls<Call>` samples and shows one row per run; where this ADR gives `Cost` a log of `{ call: ModelCall }`, read a log of `Calls<Call>`. `PromptfooReaders` and `PromptfooSamples` take the part `P` that the call reader gives in place of the call `K`: `PromptfooCall` gives `{ call }`, and `PromptfooModelCall` gives `Calls<ModelCall>`, `{ call, calls: [call] }`. The core names this part, as a host would spell its two variants otherwise ([ADR 0018](./0018-the-cost-of-runs-is-one-row-per-run-and-a-sample-lists-its-paid-model-calls-beside-its-own-call.md)).

Changed 2026-12-10, #7501 step 0: Run is Experiment. The scorecard class `Run` is `Experiment`, Braintrust's and LangSmith's word for one scored pass over a dataset, so that "run" can mean the TREC run (ranking ADR 0009). `IdentifiedRun` is `IdentifiedExperiment`, whose field is `experiment`, `RunLog#run()` is `RunLog#experiment()`, and `src/scoring/run.ts` is `src/scoring/experiment.ts`. The text below keeps the names of its date.

Superseded in part on 2026-12-13 (#8093) for `Latency`. `Latency` takes one run or more and shows p50, p95 and p99 of each, and `Throughput` shows the answers per second of each run that names its wall time ([ADR 0017](./0017-the-speed-of-runs-is-their-build-their-latency-at-p50-p95-and-p99-and-their-throughput-one-row-per-run.md)).

Status: Accepted 2026-12-08 (backlog #7630, #7501).

Status update (2026-12-08, 786d2685, #7630): the replay variant of `Call` is `{ readonly replayed: true; readonly latencyMs?: never }`, not `{ replayed: true }` as the decision below gives it. A blind review of a6cc34f9 found that TypeScript splits a boolean discriminant, so `{ replayed: cached, latencyMs }` with `cached: boolean` was a `Call` and a replay could still hold a latency; only an object literal was refused. With `latencyMs?: never` the boolean form does not compile, and the illegal-state row "A replay claims a latency" holds. A type test in `src/scoring/run-log.test.ts` pins it, with a model call's required `requestModel` and a new call's required `latencyMs`. The same commit makes `Cost` show "—" or "<sum> (<n> of <N> calls)" for a value that only some calls know, never a zero for an unknown, and its claim name a spend only over the calls whose price it knows (report ADR 0002).

Decision-makers: Ezz, on the split between an optional call and a sample of parts ("refactor it to be composable", "no backward compatibility", "make sure we don't represent illegal states anywhere", 2026-12-08); the zukhruf session fcc1601b, on the types from the evidence below.

`Sample` required a `latencyMs: number` and a `call: Call` ([ADR 0007](./0007-a-run-log-keeps-each-answer-of-a-run-with-its-case-scorecard-metadata-usage-and-latency.md)), and `RunInfo` a `requestModel: string | undefined`. ADR 0007 surveyed only runners that call a model, so it never asked what a sample of a system with no model holds. A retriever, a BM25 baseline, or a run read from a file of scores (trec_eval `-q`) calls no model, and a file of scores has no latency either. Each host that builds such a log writes filler that claims a call that did not happen:

- memory-curator `eval/score.ts:156`: `call: { replayed: false, usage: undefined, responseModel: undefined }`.
- retrieval-eval `packages/report/src/scores-log.ts:60-61`: `latencyMs: Number.NaN` and the same call, under a comment that names #7630.
- The package's own test fixture, `src/testing/sample.ts`: `latencyMs: 0`, the same call, and `case: null`.

Only `CostAndLatency` read `call` and `latencyMs`, and it read the latency and the usage of a model call together. Every other building block (Summary, Verdicts, TestScores, TestsMoved, Cutoffs, Influence and the others) renders a log with no call. The sample also held `weight` beside `case`, though the weight belongs to the case (`Run.add` refuses "the weight belongs to the case", `src/scoring/run.ts:26`), so the two could disagree.

## Decision

A sample is a core that every runner knows, and a runner adds the parts that it knows by intersection; a building block that reads a part takes only a log whose samples have it.

A building block reads exactly the part it needs, so latency (any call) and cost (a model call) are two sections, `Latency` and `Cost`, and `CostAndLatency` goes. The leaders keep them apart: Braintrust shows Duration, Tokens and Cost as separate metrics, and Inspect AI keeps `EvalSample.model_usage` apart from `total_time`.

```ts
type Sample<Answer, C extends Weighted> = Facts<C> &
  (
    | { outcome: 'answered'; answer: Answer }
    | { outcome: 'failed'; answer: null; error: string } // ADR 0005
  ); // Facts: test, epoch, case, scorecard, metadata

type Call = { replayed: false; latencyMs: number } | { replayed: true };
type ModelCall = Call & {
  requestModel: string; // OpenTelemetry GenAI gen_ai.request.model
  responseModel: string | undefined; // gen_ai.response.model
  usage: Usage | undefined;
};
type RunInfo = { id: string; label: string; createdAt: Date };

class RunLog<out Answer, out C extends Weighted, out Part = unknown> {
  readonly samples: readonly (Sample<Answer, C> & Part)[];
}
class RunPair<out Answer, out C extends Weighted, out Part = unknown> {}
class Latency<Answer, C extends Weighted> {
  constructor(log: RunLog<Answer, C, { readonly call: Call }>);
}
class Cost<Answer, C extends Weighted> {
  constructor(log: RunLog<Answer, C, { readonly call: ModelCall }>);
}
```

Each illegal state and the type that removes it:

| Illegal state                                                            | Before                                      | Now                                                                                                                            |
| ------------------------------------------------------------------------ | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| A sample of a system with no call claims a call                          | `call: Call` required                       | The core has no call; a runner that has one adds `{ call: Call }`                                                              |
| A file of scores claims a latency                                        | `latencyMs: number` on the core             | The latency is on a new `Call`                                                                                                 |
| A replay claims a latency (its time is a read)                           | `latencyMs` beside `replayed: true`         | `{ replayed: true }` has no `latencyMs`                                                                                        |
| A call of no model claims a usage or a model                             | `usage` and `responseModel` on every `Call` | They are on `ModelCall` only                                                                                                   |
| A run of a model call says it asked for no model                         | `RunInfo.requestModel: string \| undefined` | `ModelCall.requestModel: string`, on the call, as OpenTelemetry puts it on the span                                            |
| A sample's weight disagrees with its case's                              | `weight` beside `case`                      | `case.weight` is the only weight; `RunLog#run` reads it                                                                        |
| A case with no data is a null                                            | `case: null` in the fixture                 | `C extends Weighted`: a case with no data of its own is `{ weight }`                                                           |
| One log mixes samples with a call and without one                        | (any optional call)                         | `Part` is one type for every sample of a log                                                                                   |
| `Latency` reads a log with no calls, or `Cost` a log with no model calls | (any optional call needs a runtime refusal) | Their parameters are `RunLog<A, C, { call: Call }>` and `RunLog<A, C, { call: ModelCall }>`, so such a log does not type-check |

The `out` annotations are part of the decision. Without `out Part`, TypeScript 5 and 7 measure the variance of `Part` wrong, and `new Cost(log)` compiled for a log whose samples have no `call`, though the samples array alone is refused (probe of the session fcc1601b, 2026-12-08). With `out`, a log with more parts is a log with fewer: `Summary` takes a core log and a log of model calls alike.

The promptfoo adapter cannot know whether a provider calls a model, so the host gives the call reader, as it gives the `CaseReader` ([ADR 0009](./0009-the-promptfoo-adapter-gives-the-samples-of-a-run-with-the-latest-result-of-each-answer.md)): `PromptfooReaders` has `call: { from(result): K }`, and `PromptfooSamples<Answer, C, K extends Call>` gives `Sample<Answer, C> & { call: K }`. `PromptfooCall` gives a `Call` (`response.cached` is a replay, else `latencyMs` of the row); `PromptfooModelCall({ requestModel, responseModel })` gives a `ModelCall`, with the usage of `tokenUsage` and `cost`. The top-level `responseModel` reader goes. The core exports no name for `{ readonly call: K }`: no leader names it.

## Considered Options

- **`call?: Call`, with the latency required on the core** (the proposed ADR 0012 at 687f1c25, `docs/design/test-collections/adr/0012-…`). One log can mix samples with a call and without one, and a section that reads the call must refuse a log without calls at run time. The latency stays filler for a file of scores, and a replay still has a latency.
- **A union `execution: { kind: 'measured', … } | { kind: 'none' }` on the core.** A discriminant at run time for what the runner knows when it builds the log. One log can still mix the two kinds, and every reader branches on a kind that one log never varies.
- **Two sample types, one with a model call and one without.** It doubles each reader of samples for one field, and a third fact (such as a retriever's latency with no model) needs a third type. Parts compose; types per combination do not.
- **A sample of parts, with variance annotations.** Each fact lives in one value, and the compiler refuses each state of the table above. This option is chosen.

## Consequences

- No alias, shim or fallback: every caller moves (no backward compatibility, Ezz 2026-12-08).
- A host that builds samples by hand drops `weight`, `latencyMs` and `call` from the core, gives a case with its `weight` (`{ weight }` when the case has no data of its own), and adds `call` only when its system made one: memory-curator `eval/score.ts` (a `Call` with its latency, or no call), retrieval-eval `packages/report/src/scores-log.ts` (no call; stage 2's per-query latency becomes a `Call` when the log carries it).
- A promptfoo host gives `call: new PromptfooModelCall({ requestModel, responseModel })` in place of its `responseModel` reader, and drops `requestModel` from its `RunInfo`; a provider that calls no model gives `call: new PromptfooCall()`. offers-evals writes `requestModel` in its `RunInfo` today (`apps/offers/src/report/page.ts:92`, `apps/sob/src/report/pages.ts:101`) and a `responseModel` reader (`apps/offers/src/samples.ts:21`, `apps/sob/src/summary/samples.ts:47`); both move into its `PromptfooModelCall`.
- A building block that reads `case` or `metadata` only gains the bound `C extends Weighted`; its behaviour does not change. `Latency` gives the latency rows and `Cost` the token and cost rows that `CostAndLatency` gave for the same promptfoo rows, each with a claim of its own numbers; a host that showed `CostAndLatency` shows `Latency` and `Cost` (offers-evals `apps/offers/src/report/page.ts:123`), and a host whose calls are not model calls shows `Latency` alone.
- A new part (a retriever's latency with no model, a judge's call) is a new type that a runner intersects, and the building block that reads it names it in its parameter. The core does not change.

## Confirmation

- The type tests in `src/report/latency.test.ts` and `src/report/cost.test.ts`: `@ts-expect-error` lines that `nx run evals:typecheck` fails on if `Latency` takes a core log, or `Cost` takes a core log or a log of plain `Call`s, and a `Latency` of a log of `Call`s and of a log of `ModelCall`s that builds.
- `src/promptfoo/promptfoo-call.test.ts` and `src/promptfoo/promptfoo-model-call.test.ts`: a replay has no latency, a new call keeps `result.latencyMs`, and a model call keeps the models and the usage of its first call on a replay. `src/promptfoo/promptfoo-samples.test.ts` runs the real promptfoo CLI with `PromptfooModelCall`, and its afterAll extension with `PromptfooCall`.
- `src/scoring/run-log.test.ts`: the run of a log weighs each test by the weight of its case, and still refuses epochs of one test with cases of other weights.
- The leaders keep the call and its usage per sample, and leave them out when there is none. Inspect AI: `EvalSample.model_usage` defaults to `{}` and `total_time` is optional (`src/inspect_ai/log/_log.py:565,584-593`). promptfoo: `EvaluateResult.tokenUsage`, `cost` and `response` are optional (`src/types/index.ts:401-412`). OpenTelemetry GenAI puts `gen_ai.request.model` and `gen_ai.response.model` on the span of one call, not on the run. Both read in the researcher report of #7630 (`~/.claude/scratch/research/evals-report-gaps-real-or-by-design.md`). .NET Microsoft.Extensions.AI.Evaluation: `ScenarioRunResult.ChatDetails` "Can be null if none of the IEvaluators invoked during the execution of the ScenarioRun use an LLM", and `ChatTurnDetails` holds `Latency`, `Model?`, `ModelProvider?`, `Usage?`, `CacheKey?` and `CacheHit?` (dotnet/extensions `src/Libraries/Microsoft.Extensions.AI.Evaluation.Reporting/CSharp/ScenarioRunResult.cs` and `ChatTurnDetails.cs`, read with `gh api` in the session fcc1601b, 2026-12-08).
