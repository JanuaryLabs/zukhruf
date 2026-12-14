import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { test } from '@zukhruf/parameterized-test';

import {
  Precision,
  Recall,
  RunLog,
  SampleAveraged,
  type Scorer,
  ScorerSet,
} from '../index.ts';
import {
  AveragePrecision,
  NormalizedDcg,
  RankedMatches,
  type Ranking,
  RankingComparer,
  ReciprocalRank,
  RunSamples,
  TrecQrels,
  TrecRun,
} from './index.ts';

// ../fixtures/test-collections/expected.json holds what trec_eval at the
// commit under "trec_eval", built by generate.py, gave for the run files of
// the fixture folder (the order of each query, from its recip_rank; the
// count of each query, its num_ret; the name, its runid), what pytrec_eval
// 0.5.11's parse_run and ranx 0.3.21's Run.from_file read from the written
// run, and trec_eval -q's values for inputs/sets without -c and with -c, to
// 4 decimals. A mapping is a list of [key, value] pairs, so its order
// survives.
type Pairs<Value> = readonly (readonly [string, Value])[];
type TrecEvalRun = {
  readonly runid: string;
  readonly num_ret: Pairs<number>;
  readonly ranked: Pairs<readonly string[]>;
};

const folder = join(import.meta.dirname, '../fixtures/test-collections');
const expected: {
  readonly trec_eval: string;
  readonly 'inputs/run.txt': { readonly trec_eval: TrecEvalRun };
  readonly 'written/run.txt': {
    readonly trec_eval: TrecEvalRun;
    readonly pytrec_eval: Pairs<Pairs<number>>;
    readonly ranx: {
      readonly name: string;
      readonly run: Pairs<Pairs<number>>;
    };
  };
  readonly 'inputs/sets': {
    readonly intersection: Pairs<Pairs<number>>;
    readonly complete: Pairs<Pairs<number>>;
  };
} = JSON.parse(readFileSync(join(folder, 'expected.json'), 'utf8'));
const file = (path: string) => readFileSync(join(folder, path), 'utf8');

const asJson = (pairs: Pairs<Pairs<number>>) =>
  Object.fromEntries(
    pairs.map(([query, documents]) => [query, Object.fromEntries(documents)]),
  );

test('the run fixture was made with trec_eval at the commit that the golden tests name', () => {
  assert.equal(expected.trec_eval, '5a3423cf19024371c2ca8c666ac70d83b4a36b71');
});

void test.each(
  [
    { path: 'inputs/run.txt', reads: expected['inputs/run.txt'].trec_eval },
    { path: 'written/run.txt', reads: expected['written/run.txt'].trec_eval },
  ],
  ({ path, reads }) =>
    test(`trecRun.parse reads ${path} to the documents, the order and the name that trec_eval reads`, () => {
      const run = new TrecRun().parse(file(path), { name: 'last' });

      assert.deepEqual(
        Object.fromEntries(
          [...run.queries].map((query) => [
            query,
            run.ranked(query).map(({ id }) => id),
          ]),
        ),
        Object.fromEntries(reads.ranked),
      );
      assert.deepEqual(
        Object.fromEntries(
          [...run.queries].map((query) => [query, run.ranked(query).length]),
        ),
        Object.fromEntries(reads.num_ret),
      );
      assert.equal(run.name, reads.runid);
    }),
);

test('trecRun.stringify writes a run that pytrec_eval and ranx read back to the same scores and name', () => {
  const run = new TrecRun().parse(file('inputs/run.txt'), { name: 'last' });

  const text = new TrecRun().stringify(run);

  assert.equal(text, file('written/run.txt'));
  const scores = Object.fromEntries(
    [...run.queries].map((query) => [
      query,
      Object.fromEntries(run.ranked(query).map(({ id, score }) => [id, score])),
    ]),
  );
  const { pytrec_eval, ranx } = expected['written/run.txt'];
  assert.deepEqual(asJson(pytrec_eval), scores);
  assert.deepEqual(asJson(ranx.run), scores);
  assert.equal(ranx.name, run.name);
});

// trec_eval's names of the measures of inputs/sets, each the mean over the
// queries as trec_eval takes it: a query with no relevant document scores 0.
const measures = (): Record<string, Scorer<Ranking>> => {
  const mean = (scorer: Scorer<Ranking>) =>
    new SampleAveraged(scorer, { whenEmpty: 0 });
  return {
    map: mean(new AveragePrecision()),
    recip_rank: mean(new ReciprocalRank()),
    P_5: mean(new Precision(new RankedMatches({ k: 5 }))),
    recall_5: mean(new Recall(new RankedMatches({ k: 5 }))),
    ndcg_cut_5: mean(new NormalizedDcg({ k: 5 })),
  };
};

// trec_eval prints 4 decimals, so a value is within half of the last digit.
const assertPrinted = (actual: number, printed: number, label: string) =>
  assert.ok(
    Math.abs(actual - printed) <= 0.00005,
    `${label}: ${actual} is not trec_eval's ${printed}`,
  );

void test.each(
  [
    {
      queries: 'intersection',
      trecEval: 'trec_eval',
      printed: expected['inputs/sets'].intersection,
    },
    {
      queries: 'complete',
      trecEval: 'trec_eval -c',
      printed: expected['inputs/sets'].complete,
    },
  ] as const,
  ({ queries, trecEval, printed }) =>
    test(`RunSamples with the query set '${queries}' scores each query and the mean of each measure as ${trecEval} does`, () => {
      const qrels = new TrecQrels().parse(file('inputs/sets/qrels.txt'));
      const run = new TrecRun().parse(file('inputs/sets/run.txt'), {
        name: 'bm25',
      });

      const log = new RunLog(
        { id: 'sets', label: run.name, createdAt: new Date(0) },
        new RunSamples(run, {
          qrels,
          scorer: new ScorerSet(measures(), {
            comparer: new RankingComparer(),
          }),
          queries,
        }),
      );

      const perQuery = printed.filter(([query]) => query !== 'all');
      assert.deepEqual(
        log.samples.map(({ test }) => test),
        perQuery.map(([query]) => query),
      );
      for (const [query, values] of perQuery) {
        const sample = log.samples.find(({ test }) => test === query);
        for (const [name, value] of values)
          assertPrinted(
            sample?.scorecard.ratios.get(name)?.value ?? Number.NaN,
            value,
            `${name} of ${query}`,
          );
      }
      const means = printed.find(([query]) => query === 'all')?.[1] ?? [];
      assert.equal(means.length, Object.keys(measures()).length);
      const experiment = log.experiment();
      for (const [name, value] of means)
        assertPrinted(
          experiment.total(name).value,
          value,
          `the mean of ${name}`,
        );
    }),
);
