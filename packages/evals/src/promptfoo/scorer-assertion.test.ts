import assert from 'node:assert/strict';

import { ResultFailureReason } from 'promptfoo';

import { test } from '@zukhruf/parameterized-test';
import { PromptfooFolder } from '@zukhruf/testing/promptfoo';

import { ExactMatch, TextVarsCase, TreeWalk } from '../structured/index.ts';
import { ScorerAssertion } from './index.ts';

const source = (path: string) => new URL(path, import.meta.url).href;

// Answers every test with {"a": 1}.
const provider = `export default class {
  id() {
    return 'answers-a';
  }
  async callApi() {
    return { output: '{"a": 1}' };
  }
}
`;

test('a run gives the named score of a plain scorer as the ratio of sums of its rows, and of a SampleAveraged scorer as the mean of its rows', async (t) => {
  // Arrange
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: {
      'package.json': '{"type":"module"}',
      'scorers.ts': `import { Recall, SampleAveraged } from '${source('../index.ts')}';
import { PathMatches, TextVarsCase, TreeWalk } from '${source('../structured/index.ts')}';
import { AssertionModule, ScorerAssertion } from '${source('./index.ts')}';

const rule = { weight: 1, threshold: 0, comparer: new TreeWalk(), cases: new TextVarsCase() };
export const scorers = new AssertionModule(import.meta.url, {
  key_recall: new ScorerAssertion(new Recall(new PathMatches()), rule),
  key_recall_mean: new ScorerAssertion(new SampleAveraged(new Recall(new PathMatches()), { whenEmpty: 0 }), rule),
});
export default scorers.functions;
`,
      'promptfooconfig.ts': `import { scorers } from './scorers.ts';

export default {
  prompts: ['{{q}}'],
  providers: ['file://provider.mjs'],
  defaultTest: { assert: scorers.assert('key_recall', 'key_recall_mean') },
  tests: [
    { vars: { q: 'half', expected: '{"a": 1, "b": 2}' } },
    { vars: { q: 'full', expected: '{"a": 1}' } },
  ],
};
`,
      'provider.mjs': provider,
    },
  });

  // Act
  const summary = await folder.eval([], { signal: t.signal });

  // Assert
  const metrics = summary.prompts[0]?.metrics;
  const run = (name: string) =>
    (metrics?.namedScores[name] ?? Number.NaN) /
    (metrics?.namedScoreWeights?.[name] ?? Number.NaN);
  assert.deepEqual(
    [run('key_recall'), run('key_recall_mean')],
    [(1 + 1) / (2 + 1), (1 / 2 + 1) / 2],
    'Found keys 1 + 1 of expected keys 2 + 1, and the mean of the rows 1/2 and 1',
  );
});

void test.each(
  [
    { threshold: 0.5, success: true, failureReason: ResultFailureReason.NONE },
    {
      threshold: 0.6,
      success: false,
      failureReason: ResultFailureReason.ASSERT,
    },
  ],
  ({ threshold, success, failureReason }) =>
    test(`a row whose value is 1/2 ${success ? 'passes' : 'fails'} the threshold ${threshold}, with the value as its score`, async (t) => {
      // Arrange
      await using folder = await PromptfooFolder.create({
        environment: process.env,
        files: {
          'package.json': '{"type":"module"}',
          'scorers.ts': `import { Recall } from '${source('../index.ts')}';
import { PathMatches, TextVarsCase, TreeWalk } from '${source('../structured/index.ts')}';
import { AssertionModule, ScorerAssertion } from '${source('./index.ts')}';

export const scorers = new AssertionModule(import.meta.url, {
  key_recall: new ScorerAssertion(new Recall(new PathMatches()), {
    weight: 1,
    threshold: ${threshold},
    comparer: new TreeWalk(),
    cases: new TextVarsCase(),
  }),
});
export default scorers.functions;
`,
          'promptfooconfig.ts': `import { scorers } from './scorers.ts';

export default {
  prompts: ['{{q}}'],
  providers: ['file://provider.mjs'],
  defaultTest: { assert: scorers.assert('key_recall') },
  tests: [{ vars: { q: 'half', expected: '{"a": 1, "b": 2}' } }],
};
`,
          'provider.mjs': provider,
        },
      });

      // Act
      const summary = await folder.eval([], { signal: t.signal });

      // Assert
      const [row] = summary.results;
      assert.deepEqual(
        [row?.success, row?.failureReason, row?.score],
        [success, failureReason, 1 / 2],
      );
    }),
);

test('a gate that fails its threshold gives its explanation in the reason', () => {
  // Arrange
  const grade = new ScorerAssertion(new ExactMatch(), {
    weight: 1,
    threshold: 1,
    comparer: new TreeWalk(),
    cases: new TextVarsCase(),
  }).grade('exact_match');

  // Act
  const result = grade('{"a": 2}', { vars: { expected: '{"a": 1}' } });

  // Assert
  assert.equal(result.pass, false);
  assert.equal(
    result.reason,
    'exact_match 0 < threshold 1: the canonical JSON of the actual value is not that of the expected value',
  );
});
