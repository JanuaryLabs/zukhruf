import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { EvaluateSummaryV3 } from 'promptfoo';

import { PromptfooFolder } from '@zukhruf/testing/promptfoo';

import { Ratio, Recall, ScorerSet } from '../index.ts';
import {
  ParseSuccess,
  TreeWalk,
  ValueMatches,
  ValueVarsCase,
} from '../structured/index.ts';
import { FailedCall } from './index.ts';

// Runs promptfoo eval in a folder on two cases: a provider of the consumer's
// own answers case a, and its call of case b fails, so it answers
// FailedCall's response. A ScorerAssertion scores the recall.
async function evaluate(signal: AbortSignal): Promise<EvaluateSummaryV3> {
  const source = (path: string) => new URL(path, import.meta.url).href;
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: {
      'package.json': '{"type":"module"}',
      'assertion.ts': `import { Recall } from '${source('../index.ts')}';
import { ValueVarsCase, TreeWalk, ValueMatches } from '${source('../structured/index.ts')}';
import { AssertionModule, ScorerAssertion } from '${source('./index.ts')}';

export const module = new AssertionModule(import.meta.url, {
  recall: new ScorerAssertion(new Recall(new ValueMatches()), {
    weight: 1,
    threshold: 0,
    comparer: new TreeWalk(),
    cases: new ValueVarsCase(),
  }),
});
export default module.functions;
`,
      'provider.ts': `import { FailedCall } from '${source('./index.ts')}';

export default class {
  id() {
    return 'fails-b';
  }
  async callApi(prompt: string) {
    if (prompt === 'b')
      return new FailedCall('the call of b timed out').response({ harness: 'h1' });
    return { output: '{"a": 1, "b": 2}', metadata: { harness: 'h1' } };
  }
}
`,
      'promptfooconfig.ts': `import { module } from './assertion.ts';

export default {
  prompts: ['{{q}}'],
  providers: ['file://provider.ts'],
  defaultTest: { assert: module.assert('recall') },
  tests: [
    { vars: { q: 'a', expected: { a: 1, b: 2 } } },
    { vars: { q: 'b', expected: { a: 1 } } },
  ],
};
`,
    },
  });
  return await folder.eval([], { signal });
}

test('a case whose provider answers with the response of a FailedCall keeps its expected values in the pooled whole', async (t) => {
  const summary = await evaluate(t.signal);

  const [prompt] = summary.prompts;
  assert.ok(prompt);
  assert.deepEqual(
    [
      prompt.metrics?.namedScores['recall'],
      prompt.metrics?.namedScoreWeights?.['recall'],
    ],
    [2, 3],
  );
});

test('the result of a FailedCall response is graded, not an error result, and its metadata has the reason beside the metadata of the provider', async (t) => {
  const summary = await evaluate(t.signal);

  const failed = summary.results.find((row) => row.vars['q'] === 'b');
  assert.ok(failed);
  // ResultFailureReason.NONE: promptfoo graded the answer, and the
  // assertion, which has no gate, passed. An error result would be ERROR (2).
  assert.equal(failed.failureReason, 0);
  assert.equal(failed.error, undefined);
  assert.equal(failed.response?.output, FailedCall.answer);
  assert.deepEqual(failed.response?.metadata, {
    harness: 'h1',
    failed: 'the call of b timed out',
  });
  assert.equal(summary.prompts[0]?.metrics?.testErrorCount, 0);
});

test('./structured reads the answer null as an unparsed answer: no parse, and no actual value', () => {
  const scorer = new ScorerSet(
    {
      'parse success': new ParseSuccess(),
      recall: new Recall(new ValueMatches()),
    },
    { comparer: new TreeWalk() },
  );

  const scorecard = scorer.score(
    FailedCall.answer,
    new ValueVarsCase().from({ expected: { a: 1 } }),
  );

  assert.deepEqual(
    [...scorecard.ratios],
    [
      ['parse success', new Ratio(0, 1)],
      ['recall', new Ratio(0, 1)],
    ],
  );
});
