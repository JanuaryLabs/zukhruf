# A run log keeps each answer of a run with its case, scorecard, metadata, usage and latency

Superseded in part on 2026-12-14 (#8183) for point 5. A sample lists its paid model calls in `calls: readonly ModelCall[]`, each replay with the usage of the call that first made it, and what a run spent is the usage of its model calls that were not replayed ([ADR 0018](./0018-the-cost-of-runs-is-one-row-per-run-and-a-sample-lists-its-paid-model-calls-beside-its-own-call.md)).

Changed 2026-12-10, #7501 step 0: Run is Experiment. The scorecard class `Run` is `Experiment`, Braintrust's and LangSmith's word for one scored pass over a dataset, so that "run" can mean the TREC run (ranking ADR 0009). `IdentifiedRun` is `IdentifiedExperiment`, whose field is `experiment`, `RunLog#run()` is `RunLog#experiment()`, and `src/scoring/run.ts` is `src/scoring/experiment.ts`. The text below keeps the names of its date.

Superseded in part on 2026-12-08 (#7630) for points 2 and 5 and the status update of 2026-12-01. A sample is a core (test, epoch, case, scorecard, metadata, outcome) with no weight, latency or call: the weight is `case.weight`. A runner adds a `call: Call` (new with its `latencyMs`, or replayed with none) or a `call: ModelCall` (a `Call` with `requestModel`, `responseModel` and `usage`), and `RunInfo` has no `requestModel` ([ADR 0012](./0012-a-sample-is-a-core-and-the-parts-that-its-runner-knows.md)).

Status update (2026-12-01, #6329): a call keeps the model that generated its answer, and a run keeps the model it asked for. `Call` gains `responseModel: string | undefined`, the model as the response names it (OpenTelemetry GenAI `gen_ai.response.model`, Inspect AI's `ModelOutput.model`); for a replay it is the first call's model, as the usage is (point 5). `RunInfo` gains `requestModel: string | undefined`, the model the run asked for (OpenTelemetry GenAI `gen_ai.request.model`, Inspect AI's `EvalSpec.model`), beside the label, which stays the name a page shows; a system with no model, such as a baseline, has none. The two differ when a router serves a request with another model, as OpenRouter can, which offers-evals' climb checks for each answer (offers-evals #4593). Both are required keys whose value may be undefined, like the usage, so a runner states that it does not know. The promptfoo adapter reads the response model through a reader of the host (core ADR 0009): promptfoo 0.126.0 keeps no response model on a chat row.

Status: accepted and built (2026-11-27, #6109): `src/scoring/run-log.ts`. Ezz ruled the shape (value objects built with `new`; "Adapter + Iterator" for the reader). The log also refuses epochs of one test with other weights when it is built, since `Run.add` refuses them (ADR 0004, point 2).

## Context

A report shows more than the ratios of a run. The summary needs the score of each answer, the field diff needs the answer and its case, the slices need the metadata of the test, and the cost table needs the tokens and the latency of each call. `Run` of ADR 0004 holds only the scorecards of the tests, with their epochs, because `PairedBootstrap` needs nothing else.

Every surveyed library that reports runs has a record of the run, and its reports read that record:

| Library                                 | The record                                              | One answer                                                                                                     |
| --------------------------------------- | ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Inspect AI                              | `EvalLog` (`inspect_ai/log`)                            | `EvalSample`: id, epoch, input, target, output, scores, metadata, model usage, time, error                     |
| .NET Microsoft.Extensions.AI.Evaluation | the results of an execution in `IEvaluationResultStore` | `ScenarioRunResult`: scenario, iteration, messages, model response, evaluation result                          |
| Go x/perf                               | a `benchfmt` file                                       | `benchfmt.Result`: name, iterations, values with units                                                         |
| promptfoo                               | an eval in its database                                 | `EvaluateResult`: test case, vars, response, named scores, metadata, repeat index, latency, token usage, error |

Inspect AI's `analysis` builds its data frames from `inspect_ai.log` alone, and .NET's Reporting package references only the core of the evaluation libraries.

## Decision

1. **The core has `RunLog`: the samples of one run, with the facts of the run.** `new RunLog(info, samples)` takes the facts and any iterable of samples, such as the adapter of a runner (ADR 0009). `RunLog<Answer, C>` is generic over the answer and the case, as the core is (ADR 0002). Its facts are an id, a label (the model or the provider, as the runner names it) and a time.
2. **A sample is one answer to one test.** It holds the test id, the epoch (promptfoo's `repeatIndex`, Inspect AI's word), the weight of the test, the case, the scorecard, the metadata of the test, the latency, and the usage when the runner measured it.
3. **A sample is answered or failed, and the type says which.** An answered sample has its answer. A failed sample has the answer null and the error (ADR 0005). There is no field that is filler for the other kind.
4. **`Usage` holds the tokens and the cost of one call.** Input tokens, output tokens, the input tokens that the provider read from its prompt cache, and the cost when the runner knows its price.
5. **A sample says whether its answer was replayed.** A replayed answer came from a cache of the runner or the harness, with no new call (promptfoo's `response.cached`). It is not the provider's prompt cache of point 4. A replayed sample has no usage: it spent nothing. A page shows what a run spent on its new calls and counts its replayed answers apart, as Braintrust and promptfoo show cached work apart from spend (offers-evals #6114, closed 2026-11-27: no harness has to keep the usage of a first call).
6. **A run log gives the `Run` of ADR 0004.** `log.run()` adds the scorecard of each sample, so `PairedBootstrap` and `Totals` read a log without a second reader.
7. **Two samples of one test and epoch are a `RangeError`.** The reader of a runner keeps one result for each (ADR 0009).
8. **`new RunPair(baseline, change)` holds two logs on the same tests, and refuses others.** A test that only one log has, or a test with another weight, is a `RangeError` that names each such test, the rule of ADR 0004, point 4, moved to the moment the pair is built. A building block of two runs takes a `RunPair`, so it never meets two logs with different tests.

## Consequences

- `Run` stays as it is. A caller that has only scorecards still builds a `Run`.
- `RunLog`, `Sample` and `RunPair` are value objects: built with `new`, never changed. Ezz ruled for "Adapter + Iterator" over a static reader (2026-11-27).
- The zero-consumer test: a runner of any kind gives one record for each answer, so the record is a fact of the eval, not of one host.
- The words: a run log and a sample. "Log" is Inspect AI's word for the record of a run; "sample" is its word for one answer and is the word of `Bootstrap` for one resampled unit.

## Status, 2026-11-27, later

Point 5 changed after the code of 2f246383. A replayed sample keeps the usage of the call that first gave its answer, and `Call` is `{ replayed, usage }` for both kinds. A replay spent nothing, so what a run spent is the usage of its samples that were not replayed. promptfoo, the runner, does the same: for a cached answer it keeps the tokens of the answer and counts the tokens and the cost that the run incurred apart (`incurredTokenUsage`, `incurredCost`), and its summary prints the two. A replay with no usage dropped what the answer cost, which a page needs to say what a run of new calls would cost. offers-evals #6114 made its provider report a replay's stored usage and price (offers-evals 8723a77); promptfoo sets the incurred usage and cost of a cached row to 0 itself.
