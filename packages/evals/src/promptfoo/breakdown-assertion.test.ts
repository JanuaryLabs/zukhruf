import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PromptfooFolder } from '@zukhruf/testing/promptfoo';

test('a breakdown adds a named score for each group, weighted by its whole, and leaves the score and the pass of the test to the scorers', async (t) => {
  // Arrange
  const source = (path: string) => new URL(path, import.meta.url).href;
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: {
      'package.json': '{"type":"module"}',
      'scorers.ts': `import { Recall } from '${source('../index.ts')}';
import { ExactMatch, PerField, TextVarsCase, TreeWalk, ValueMatches } from '${source('../structured/index.ts')}';
import { AssertionModule, BreakdownAssertion, ScorerAssertion } from '${source('./index.ts')}';

export const scorers = new AssertionModule(import.meta.url, {
  exact_match: new ScorerAssertion(new ExactMatch(), {
    weight: 1,
    threshold: 0,
    comparer: new TreeWalk(),
    cases: new TextVarsCase(),
  }),
  recall: new BreakdownAssertion(new PerField(new Recall(new ValueMatches())), {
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
  defaultTest: { assert: scorers.assert('exact_match', 'recall') },
  tests: [{ vars: { q: 'a', expected: '{"a": 1, "b": [1, 2]}' } }],
};
`,
      'provider.mjs': `export default class {
  id() {
    return 'answers';
  }
  async callApi() {
    return { output: '{"a": 1, "b": [1, 3]}' };
  }
}
`,
    },
  });

  // Act
  const summary = await folder.eval([], { signal: t.signal });

  // Assert
  const [row] = summary.results;
  assert.deepEqual(
    [row?.success, row?.score],
    [true, 0],
    'The test scores only its exact match, 0, and the breakdown fails no test',
  );
  assert.deepEqual(row?.namedScores, {
    exact_match: 0,
    '$.a recall': 1,
    '$.b[*] recall': 1 / 2,
  });
  assert.deepEqual(row?.gradingResult?.namedScoreWeights, {
    exact_match: 1,
    '$.a recall': 1,
    '$.b[*] recall': 2,
  });
});
