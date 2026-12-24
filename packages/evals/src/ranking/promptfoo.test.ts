import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { z } from 'zod';

import { PromptfooFolder } from '@zukhruf/testing/promptfoo';

import { RunLog, Totals } from '../index.ts';
import { PromptfooCall, PromptfooSamples } from '../promptfoo/index.ts';
import { pairs } from '../testing/pairs.ts';
import { QrelsVarsCase } from './index.ts';

// Case 5 of fixtures/pytrec-eval/expected.json (generate.py): 12 queries,
// as pytrec_eval 0.5.11, built against trec_eval 10.0, scored them.
const { cases } = z
  .object({
    cases: z.array(
      z.object({
        qrels: pairs(pairs(z.number())),
        run: pairs(pairs(z.number())),
        queries: pairs(z.record(z.string(), z.number())),
        means: z.record(z.string(), z.number()),
      }),
    ),
  })
  .parse(
    JSON.parse(
      readFileSync(
        join(import.meta.dirname, 'fixtures/pytrec-eval/expected.json'),
        'utf8',
      ),
    ),
  );

test("a promptfoo run of one row for each query scores each query as pytrec_eval does, and Totals of its run log gives the mean of the run's queries", async (t) => {
  // Arrange
  const golden = cases[5];
  assert.ok(golden);
  const qrels = new Map(golden.qrels);
  const runs = Object.fromEntries(
    golden.run.map(([query, documents]) => [
      query,
      documents.map(([id, score]) => ({ id, score })),
    ]),
  );
  const source = (path: string) => new URL(path, import.meta.url).href;
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: {
      'package.json': '{"type":"module"}',
      'scorers.ts': `import { Precision, Recall, SampleAveraged } from '${source('../index.ts')}';
import { AssertionModule, ScorerAssertion } from '${source('../promptfoo/index.ts')}';
import { AveragePrecision, NormalizedDcg, QrelsVarsCase, RankedMatches, RankingComparer, ReciprocalRank } from '${source('./index.ts')}';

const ranking = { weight: 1, threshold: 0, comparer: new RankingComparer(), cases: new QrelsVarsCase() };
const mean = (scorer) => new SampleAveraged(scorer, { whenEmpty: 0 });
export const scorers = new AssertionModule(import.meta.url, {
  ndcg_cut_5: new ScorerAssertion(mean(new NormalizedDcg({ k: 5 })), ranking),
  recall_100: new ScorerAssertion(mean(new Recall(new RankedMatches({ k: 100 }))), ranking),
  P_5: new ScorerAssertion(mean(new Precision(new RankedMatches({ k: 5 }))), ranking),
  map_cut_100: new ScorerAssertion(mean(new AveragePrecision({ k: 100 })), ranking),
  map: new ScorerAssertion(mean(new AveragePrecision()), ranking),
  recip_rank: new ScorerAssertion(mean(new ReciprocalRank()), ranking),
});
export default scorers.functions;
`,
      'provider.ts': `const runs = ${JSON.stringify(runs)};

export default class {
  id() {
    return 'provider';
  }
  async callApi(prompt: string) {
    return { output: JSON.stringify(runs[prompt]) };
  }
}
`,
      'promptfooconfig.ts': `import { scorers } from './scorers.ts';

export default {
  prompts: ['{{q}}'],
  providers: ['file://provider.ts'],
  defaultTest: {
    assert: scorers.assert('ndcg_cut_5', 'recall_100', 'P_5', 'map_cut_100', 'map', 'recip_rank'),
  },
  tests: ${JSON.stringify(
    golden.queries.map(([q]) => ({
      vars: { q, expected: Object.fromEntries(qrels.get(q) ?? []) },
    })),
  )},
};
`,
    },
  });

  // Act
  const summary = await folder.eval([], { signal: t.signal });
  const log = new RunLog(
    {
      id: 'eval',
      label: 'provider',
      createdAt: new Date(0),
    },
    new PromptfooSamples(summary.results, {
      test: (result) => String(result.vars['q']),
      cases: new QrelsVarsCase(),
      answer: (output) => output,
      call: new PromptfooCall(),
    }),
  );
  const totals = new Totals();
  for (const { scorecard, case: testCase } of log.samples)
    totals.add(scorecard, testCase.weight);

  // Assert
  const names = [
    'ndcg_cut_5',
    'recall_100',
    'P_5',
    'map_cut_100',
    'map',
    'recip_rank',
  ];
  const pick = (values: Readonly<Record<string, number>>) =>
    Object.fromEntries(names.map((name) => [name, values[name]]));
  assert.deepEqual(
    log.samples.map(({ test, scorecard }) => [
      test,
      Object.fromEntries(
        [...scorecard.ratios].map(([name, ratio]) => [name, ratio.value]),
      ),
    ]),
    golden.queries.map(([query, measures]) => [query, pick(measures)]),
  );
  assert.deepEqual(
    Object.fromEntries(names.map((name) => [name, totals.get(name).value])),
    pick(golden.means),
  );
});
