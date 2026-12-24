import { Experiment, pairTests } from './experiment.ts';
import type { Weighted } from './scorecard-scorer.ts';
import type { Scorecard } from './scorecard.ts';

// The tokens and the cost of one call (ADR 0007, point 4). cachedInput is the
// part of the input that the provider read from its prompt cache; cost is
// the price of the call when the runner knows it.
export type Usage = {
  readonly input: number;
  readonly output: number;
  readonly cachedInput: number;
  readonly cost: number | undefined;
};

// A part of a sample (ADR 0012): the call to the system that gave the
// answer, new or replayed from a cache of the runner or the harness. A new
// call took its latency; a replay has none, as its time is a cache read, not
// the system's. The replay names latencyMs as never, so a call built from a
// boolean, { replayed: cached, latencyMs }, is not a Call: TypeScript splits
// the boolean and would accept the true side with the extra latency.
export type Call =
  | { readonly replayed: false; readonly latencyMs: number }
  | { readonly replayed: true; readonly latencyMs?: never };

// A paid call to a model, answered or failed, new or replayed as a Call is,
// with the model it asked for and the model the response names (OpenTelemetry
// GenAI gen_ai.request.model and gen_ai.response.model on the span). A sample
// lists the model calls it made in its part Calls, beside its own call (ADR
// 0018): an answer of one model call lists that call, and a search with an
// embedder and a reranker lists both. responseModel is undefined when the
// response named none, such as promptfoo's chat rows, and usage when the
// runner measured none. A replay keeps its first call's response model and
// usage; it spent nothing, so what a run spent is the usage of its calls that
// were not replayed, as promptfoo keeps a cached answer's tokens and counts
// its incurred tokens apart (ADR 0007, point 5).
export type ModelCall = Call & {
  readonly requestModel: string;
  readonly responseModel: string | undefined;
  readonly usage: Usage | undefined;
};

// A part of a sample (ADR 0018): its own call K, a Call or a ModelCall, and
// the paid model calls that it made, new or replayed. An answer replayed whole
// made no new call, so each of its model calls is a replay too; a new answer
// may have made new calls and replayed others, such as a new reranker call on
// an embedder's cached vectors. An answer of one model call lists that call
// alone, and an answer of no paid call lists none.
export type Calls<K extends Call> =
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

// What every runner knows of a sample (ADR 0012). The weight is the case's.
export type SampleFacts<C extends Weighted> = {
  readonly test: string;
  readonly epoch: number;
  readonly case: C;
  readonly scorecard: Pick<Scorecard, 'ratios'>;
  readonly metadata: Readonly<Record<string, string | number | boolean>>;
};

// One answer of a run, to one test, in one epoch (ADR 0007, points 2 and 3):
// answered, with its answer, or failed, with the answer null and its error
// (ADR 0005). A runner that knows more adds its parts by intersection, such
// as Sample<Answer, C> & { readonly call: Call } (ADR 0012), or its call
// with its model calls, Sample<Answer, C> & Calls<Call> (ADR 0018).
export type Sample<Answer, C extends Weighted> =
  | (SampleFacts<C> & { readonly outcome: 'answered'; readonly answer: Answer })
  | (SampleFacts<C> & {
      readonly outcome: 'failed';
      readonly answer: null;
      readonly error: string;
    });

// The facts of a run that every runner knows: its id, its label (the model or
// the provider, as the runner names it) and its time. A runner that knows more
// of its run adds its parts by intersection, as a sample's runner does (ADR
// 0016), such as RunInfo & { readonly build: Call }: the one-off work the run
// did before its samples, such as embedding the corpus into an index, built
// with its time or reused from a cache.
export type RunInfo = {
  readonly id: string;
  readonly label: string;
  readonly createdAt: Date;
};

// The record of one run: its facts, with the parts Info of its runner, and its
// samples, each with the parts Part of its runner, in the order of the iterable
// that gave them, such as the adapter of a runner (ADR 0007, ADR 0012, ADR
// 0016). The iterable is read once. Two samples of one test and epoch are a
// RangeError, and so are epochs of one test with cases of other weights, which
// Experiment refuses when the log builds its experiment. The parameters are
// covariant (`out`): a log with more parts, of its samples or of its run, is a
// log with fewer, and TypeScript measures Part wrong without the annotation, so
// a log with no call would pass where one with calls is asked for. TypeScript
// measures Info right without one, as a log with no build is refused where one
// with a build is asked for (ADR 0016); its annotation keeps it covariant, as a
// field that takes an Info in, such as a function of one, would not compile.
// The constructor infers Part from the whole sample, beside the Sample that
// it checks: TypeScript 7.0 infers a part of two variants, such as Calls,
// from Sample<Answer, C> & Part as one of the two, and then refuses the
// samples of the other.
export class RunLog<
  out Answer,
  out C extends Weighted,
  out Part = unknown,
  out Info = unknown,
> {
  readonly info: RunInfo & Info;
  readonly samples: readonly (Sample<Answer, C> & Part)[];

  constructor(
    info: RunInfo & Info,
    samples: Iterable<Sample<Answer, C> & NoInfer<Part>> & Iterable<Part>,
  ) {
    this.info = info;
    this.samples = [...samples];
    const seen = new Set<string>();
    const doubled = this.samples.filter(({ test, epoch }) => {
      const key = JSON.stringify([test, epoch]);
      if (seen.has(key)) return true;
      seen.add(key);
      return false;
    });
    if (doubled.length > 0)
      throw new RangeError(
        `A run log has one sample for each test and epoch. Twice: ${doubled
          .map(({ test, epoch }) => `${test} (epoch ${epoch})`)
          .join(', ')}`,
      );
    this.experiment();
  }

  // The Experiment of ADR 0004: the scorecard of each sample, with the weight
  // of its case, in the order of the samples.
  experiment(): Experiment {
    const experiment = new Experiment();
    for (const { test, scorecard, case: testCase } of this.samples)
      experiment.add(test, scorecard, testCase.weight);
    return experiment;
  }
}

// Two run logs on the same tests: a baseline and a change (ADR 0007, point
// 8). A test id that one log does not have, or a test with another weight, is
// a RangeError when the pair is built, so a part that reads a pair never
// meets two logs with other tests.
export class RunPair<
  out Answer,
  out C extends Weighted,
  out Part = unknown,
  out Info = unknown,
> {
  readonly baseline: RunLog<Answer, C, Part, Info>;
  readonly change: RunLog<Answer, C, Part, Info>;

  constructor(
    baseline: RunLog<Answer, C, Part, Info>,
    change: RunLog<Answer, C, Part, Info>,
  ) {
    pairTests(baseline.experiment(), change.experiment(), 'A run pair');
    this.baseline = baseline;
    this.change = change;
  }
}
