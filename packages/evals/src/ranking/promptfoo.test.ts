import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { findPackageJSON } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command, ExitError } from '@zukhruf/process';

import { RunLog, Totals } from '../index.ts';
import { type PromptfooResult, PromptfooSamples } from '../promptfoo/index.ts';
import { QrelsVarsCase } from './index.ts';

type Pairs<Value> = readonly (readonly [string, Value])[];
type Golden = {
  readonly qrels: Pairs<Pairs<number>>;
  readonly run: Pairs<Pairs<number>>;
  readonly queries: Pairs<Readonly<Record<string, number>>>;
  readonly means: Readonly<Record<string, number>>;
};

// Case 5 of fixtures/pytrec-eval/expected.json (generate.py): 12 queries,
// as pytrec_eval 0.5.11 scored them.
const { cases }: { cases: readonly Golden[] } = JSON.parse(
  readFileSync(
    join(import.meta.dirname, 'fixtures/pytrec-eval/expected.json'),
    'utf8',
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
  await using folder = await new TemporaryFiles().directory('ranking-');
  const source = (path: string) => new URL(path, import.meta.url).href;
  await writeFile(
    join(folder.path, 'scorers.ts'),
    `import { Precision, Recall, SampleAveraged } from '${source('../index.ts')}';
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
  );
  await writeFile(
    join(folder.path, 'provider.ts'),
    `const runs = ${JSON.stringify(runs)};

export default class {
  id() {
    return 'provider';
  }
  async callApi(prompt: string) {
    return { output: JSON.stringify(runs[prompt]) };
  }
}
`,
  );
  await writeFile(
    join(folder.path, 'promptfooconfig.ts'),
    `import { scorers } from './scorers.ts';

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
  );
  const manifest = findPackageJSON('promptfoo', import.meta.url);
  assert.ok(manifest, 'promptfoo is a devDependency of the package');
  const { bin }: { bin: { promptfoo: string } } = JSON.parse(
    await readFile(manifest, 'utf8'),
  );

  // Act
  const evaluated = await new Command(
    process.execPath,
    [
      join(manifest, '..', bin.promptfoo),
      'eval',
      '-c',
      'promptfooconfig.ts',
      '--no-cache',
      '--no-table',
      '--no-progress-bar',
      '-o',
      'out.json',
    ],
    {
      cwd: folder.path,
      clock: globalThis,
      env: {
        ...process.env,
        PROMPTFOO_CONFIG_DIR: join(folder.path, 'promptfoo'),
        PROMPTFOO_DISABLE_TELEMETRY: '1',
        PROMPTFOO_DISABLE_UPDATE: '1',
        PROMPTFOO_DISABLE_SHARING: 'true',
        PROMPTFOO_PASS_RATE_THRESHOLD: '0',
      },
    },
  ).run({ signal: t.signal });
  // promptfoo exits 100 when a test fails; the export is written.
  if (evaluated.exitCode !== 0 && evaluated.exitCode !== 100)
    throw new ExitError('promptfoo eval', evaluated);
  const exported: {
    readonly results: { readonly results: readonly PromptfooResult[] };
  } = JSON.parse(await readFile(join(folder.path, 'out.json'), 'utf8'));
  const log = new RunLog(
    { id: 'eval', label: 'provider', createdAt: new Date(0) },
    new PromptfooSamples(exported.results.results, {
      test: (result) => String(result.vars['q']),
      cases: new QrelsVarsCase(),
      answer: (output) => output,
    }),
  );
  const totals = new Totals();
  for (const { scorecard, weight } of log.samples)
    totals.add(scorecard, weight);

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
