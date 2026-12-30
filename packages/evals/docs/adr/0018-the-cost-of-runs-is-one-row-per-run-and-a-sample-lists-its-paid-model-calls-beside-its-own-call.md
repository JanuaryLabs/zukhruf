# The cost of runs is one row per run, and a sample lists its paid model calls beside its own call

Tests changed on 2026-12-30 (#11984): `cost.test.ts` no longer holds the render with no NaN.

Status: Accepted 2026-12-14 (backlog #8183).

Decision-makers: Ezz, on the shape ("new Cost(logs) takes one run or more (a non-empty tuple, as Latency, ADR 0017), one row per run; a sample keeps call: Call (its own time) and gains calls: readonly ModelCall[] (its paid model calls); an LLM eval's sample has calls: [thatCall]; no alias", 2026-12-14, #8183), and after the first build on the replayed answer and the adapter ("the Calls part is a union, a replayed answer ({ call: { replayed: true } }) lists only replayed model calls, a live answer may mix new and cached ones, so 'replayed whole but a new paid call' is a type error; the promptfoo adapter gives calls: [call] itself", 2026-12-14, #8183); the implementer session of #8183, on the columns and the claims from the evidence below.

`Cost` of `./report` took one `RunLog` whose samples each had one `call: ModelCall` ([ADR 0012](./0012-a-sample-is-a-core-and-the-parts-that-its-runner-knows.md)), and showed one table of a run: a row for each number, with a column for the answers and one for the new calls. capricious (#8119) compares many retrieval systems. Each query of a system takes its own time and makes several paid model calls, such as an embedder call and a reranker call, and a BM25 system makes none. One `call` per sample cannot hold both the time of the answer and its model calls, and `Cost` could not show the runs side by side, as `Build`, `Latency` and `Throughput` show them since [ADR 0017](./0017-the-speed-of-runs-is-their-build-their-latency-at-p50-p95-and-p99-and-their-throughput-one-row-per-run.md).

The leaders keep the model calls of one sample as a list, apart from its time:

- .NET Microsoft.Extensions.AI.Evaluation: `ChatDetails.TurnDetails` is an `IList<ChatTurnDetails>`, one for each LLM call of the scenario run, each with its usage (dotnet/extensions 38eb074c57, `src/Libraries/Microsoft.Extensions.AI.Evaluation.Reporting/CSharp/ChatDetails.cs:20`).
- Inspect AI: `EvalSample.model_usage` is a `dict[str, ModelUsage]`, the usage of each model that the sample called, apart from `total_time` (inspect_ai b0a495330a, `src/inspect_ai/log/_log.py:568`).

## Decision

`Cost` takes one run or more and shows one row per run, and a sample lists the paid model calls it made in the part `Calls<K>`, beside its own call `K`, a `Call` or a `ModelCall`.

1. **A sample's own call and its model calls are two fields of one part.** `call` is the time of the answer, which `Latency` reads (ADR 0012). `calls` is each paid model call that the answer made, new or replayed, which `Cost` reads. An LLM eval whose answer is one model call has `call: thatCall, calls: [thatCall]`. A search with an embedder and a reranker has its own call and both model calls. A system that makes no paid call has `calls: []`, and its cost is a known zero.
2. **The part is a union, so an answer replayed whole lists no new model call.** An answer replayed whole made no new call; an answer that was not replayed may have made new calls and replayed others, such as a new reranker call on an embedder's cached vectors. `Calls<K>` says so in its two variants, and `spent` cannot count a call of an answer that was replayed:

   ```ts
   type Calls<K extends Call> =
     | {
         readonly call: Extract<K, { readonly replayed: true }>;
         readonly calls: readonly Extract<
           ModelCall,
           { readonly replayed: true }
         >[];
       }
     | {
         readonly call: Extract<K, { readonly replayed: false }>;
         readonly calls: readonly ModelCall[];
       };
   ```

   The part is named, unlike `{ readonly call: Call }`, as a host that reads it spells eight lines otherwise. K is the type of the sample's own call: `Cost` reads `Calls<Call>`, and the promptfoo adapter gives `Calls<ModelCall>`, whose `call` keeps its models and usage for the host. It lives in `scoring/run-log.ts`, beside `Call` and `ModelCall`.

3. **`RunLog` infers a part of two variants.** TypeScript 7.0.2 infers `Part` of `Iterable<Sample<Answer, C> & Part>`, where `Sample` is itself a union, as one of the two variants of `Calls`, and then refuses the samples of the other, also where the log is passed straight to `Cost` (probe of 2026-12-14). Its constructor takes `Iterable<Sample<Answer, C> & NoInfer<Part>> & Iterable<Part>`: `Part` is inferred from the whole sample, and each sample is checked as a `Sample` with that part. A log of a part of one variant reads as before.
4. **The promptfoo adapter gives the part of its call reader.** `PromptfooReaders<Answer, C, P>` and `PromptfooSamples<Answer, C, P>` take the part `P` that `readers.call.from(result)` gives, which the samples spread into each sample. `PromptfooCall` gives `{ readonly call: Call }`. `PromptfooModelCall` gives `Calls<ModelCall>`: its model call is the call of the sample and the one model call of the answer, `calls: [call]`, so a promptfoo host maps no sample for `Cost`.
5. **`Cost` takes `readonly [RunLog<Answer, C, Calls<Call>>, ...]`.** A log whose samples list no model calls, a log of a `call: ModelCall` alone, a list of plain `Call`s, samples with model calls and no call of their own, an answer replayed whole that lists a new model call and an empty list of runs do not type-check. A run with no sample is a `RangeError`.
6. **Its table has a row for each run, in the order the caller gives, with the columns `run`, `answers`, `model calls`, `new calls`, `input tokens`, `output tokens`, `cached input tokens`, `cost` and `spent`.** The token columns and `cost` sum every model call of the run, a replay with the usage of the call that first made it: what the run's answers cost. `spent` sums the cost of the new calls: what the run spent (ADR 0007, point 5). A cell is the sum when every call of it knows its value, "—" when none does, and the sum with the calls it covers when only some do, such as "$0.50 (1 of 3 calls)", so an unknown value never reads as zero (report ADR 0002).
7. **The claim counts the model calls, not the answers.** One run: "2 of 3 model calls were new, which spent $0.75", "… on the 1 of 3 new calls with a known price", "… at a price that the run does not know", "All 2 model calls were replayed, so the run spent nothing" and "The run made no model call, so it spent nothing". Many runs add "across the 2 runs" and sum the new calls of all of them: "2 of 3 model calls were new across the 2 runs, which spent $0.75".

```ts
class Cost<Answer, C extends Weighted> {
  constructor(
    logs: readonly [
      RunLog<Answer, C, Calls<Call>>,
      ...RunLog<Answer, C, Calls<Call>>[],
    ],
  );
}
```

| Before                                                | Now                                                       |
| ----------------------------------------------------- | --------------------------------------------------------- |
| `new Cost(log)`                                       | `new Cost([log, …])`                                      |
| a sample's `call: ModelCall`                          | its part `Calls<Call>`: its `call` and its `calls`        |
| `PromptfooModelCall.from(row)`: a `ModelCall`         | `{ call, calls: [call] }`, a `Calls<ModelCall>`           |
| `PromptfooCall.from(row)`: a `Call`                   | `{ call }`                                                |
| `PromptfooSamples<Answer, C, K extends Call>`         | `PromptfooSamples<Answer, C, P>`, P the reader's part     |
| rows of numbers, columns `answers` and `new calls`    | a row per run, columns `run`, …, `cost`, `spent`          |
| "2 of 3 answers were new calls, which spent $0.75"    | "2 of 3 model calls were new, which spent $0.75"          |
| `RangeError`: "A Cost section needs a sample to show" | `RangeError`: "A Cost section needs a sample of each run" |

## Considered Options

- **`call: ModelCall | readonly ModelCall[]`.** One field would mean the time of the answer and its model calls at once, and `Latency` would read the latency of a list. Two parts keep each fact in one value (ADR 0012).
- **`calls` in place of `call`, with the time of the answer read from its model calls.** A search's own time is not the sum of its model calls: it runs code between them, and a BM25 search has no model call but has a time.
- **The token columns of the new calls beside those of every call, as the old table had them.** Each run's row would have four more columns. The new calls change what the run spent, and `spent` shows it; the tokens of every call say what the answers cost whatever the cache held, so two runs read alike when one of them was replayed.
- **The many-run claim as the span of each run's spend, as `Latency` names the span of its medians.** A run whose new calls have no known price has no spend to put in a span, and the sum over the priced calls of all runs says what the comparison cost, with the calls that it covers.
- **`calls: readonly ModelCall[]` of one variant, as built first.** It let an answer replayed whole list a new model call, which `spent` would count. A runtime check in `Cost` would catch it only when the page is built; the union rejects it where the sample is built.
- **Hosts map `calls: [sample.call]` themselves, as built first.** Each promptfoo host wrote the same map, and one that forgot it got a type error from `Cost` far from the adapter; the reader that knows the row is a model call says so.
- **Keep `new Cost(log)` beside `new Cost([log])`.** No backward compatibility (Ezz, 2026-12-14).

## Consequences

- Each caller of `new Cost(log)` writes `new Cost([log])`, and each sample that `Cost` reads gains `calls`. In this repository, only the tests of `Cost` call it. offers-evals `apps/offers/src/report/page.ts:129` calls `new Cost(log)` and moves with the release (offers-evals #8184).
- A promptfoo host gives its samples to `Latency` and `Cost` as `PromptfooSamples` reads them: with `PromptfooModelCall`, each sample's `call` is a `ModelCall` and its `calls` is `[call]`. A host that spells the third type argument of `PromptfooReaders` or `PromptfooSamples` writes the part, `Calls<ModelCall>` or `{ readonly call: Call }`, where it wrote `ModelCall` or `Call` (offers-evals #8184).
- capricious (#8119) builds each sample with its query's `call: Call` and its paid `calls`, and shows `Cost` beside `Latency`, one row per system.

## Confirmation

- `src/report/cost.test.ts`: a row for each run in the order given, with the nine columns, all neutral; the counts and the tokens of a run of one model call per answer, of answers of several model calls (some replayed), and of answers of none (a known 0); the cost and the spend, with "—" and "(1 of 3 calls)" for unknown values; the claims of one run and of many; the `RangeError` of a run with no sample among several; the render with no NaN; and the types refuse a log with no model calls, a log of a `call: ModelCall` alone, a list of plain `Call`s and an empty list of runs (`@ts-expect-error`), samples with no call of their own and an answer replayed whole that lists a new model call, while `Cost` and `Latency` both read a log of a new answer with a new and a replayed model call and of a replayed answer with a replayed one.
- `src/promptfoo/promptfoo-call.test.ts`, `src/promptfoo/promptfoo-model-call.test.ts` and `src/promptfoo/promptfoo-samples.test.ts`: `PromptfooCall` gives `{ call }`, and `PromptfooModelCall` gives `{ call, calls: [call] }` for a new row and for a replayed one, through `PromptfooSamples` too.
- `src/scoring/run-log.test.ts` infers the part `Calls<Call>` of a new and a replayed sample from a generator, and it and `src/report/latency.test.ts` and `src/report/build.test.ts` build their samples of model calls as `call` and `calls`.
