import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { EvaluateSummaryV3 } from 'promptfoo';

import { PromptfooFolder } from '@zukhruf/testing/promptfoo';

import { Ratio, Recall, ScorerSet } from '../index.ts';
import {
  ConfigCase,
  ParseSuccess,
  TreeWalk,
  ValueMatches,
} from '../structured/index.ts';
import { FailedCall } from './index.ts';

// Runs promptfoo eval in a folder on two cases: a provider of the consumer's
// own answers case a, and its call of case b fails, so it answers
// FailedCall's response. A PromptfooAssertion scores the recall.
async function evaluate(signal: AbortSignal): Promise<EvaluateSummaryV3> {
  const source = (path: string) => new URL(path, import.meta.url).href;
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: {
      'package.json': '{"type":"module"}',
      'assertion.ts': `import { Recall, ScorerSet } from '${source('../index.ts')}';
import { ConfigCase, TreeWalk, ValueMatches } from '${source('../structured/index.ts')}';
import { PromptfooAssertion } from '${source('./index.ts')}';

export default new PromptfooAssertion(
  new ScorerSet({ recall: new Recall(new ValueMatches()) }, { comparer: new TreeWalk() }),
  new ConfigCase(),
).grade;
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
      'promptfooconfig.ts': `const recall = (expected: unknown) => ({
  type: 'javascript' as const,
  value: 'file://assertion.ts',
  config: { expected },
});

export default {
  prompts: ['{{q}}'],
  providers: ['file://provider.ts'],
  tests: [
    { vars: { q: 'a' }, assert: [recall({ a: 1, b: 2 })] },
    { vars: { q: 'b' }, assert: [recall({ a: 1 })] },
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
    new ConfigCase().from({ expected: { a: 1 } }),
  );

  assert.deepEqual(
    [...scorecard.ratios],
    [
      ['parse success', new Ratio(0, 1)],
      ['recall', new Ratio(0, 1)],
    ],
  );
});
