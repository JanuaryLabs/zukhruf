import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Assertion } from 'promptfoo';
import { z } from 'zod';

import { PromptfooFolder } from '@zukhruf/testing/promptfoo';

import { Recall, type Scorer } from '../index.ts';
import {
  type Case,
  type Comparison,
  ExactMatch,
  PathMatches,
  TextVarsCase,
  TreeWalk,
} from '../structured/index.ts';
import { holds } from '../testing/holds.ts';
import { AssertionModule, ScorerAssertion } from './index.ts';

// The part of an export of promptfoo that the test reads.
const exportedEval = z.object({
  results: z.object({
    results: z.array(
      z.object({
        vars: z.object({ q: z.string() }),
        error: z.string().nullish(),
        success: z.boolean(),
        namedScores: z.record(z.string(), z.number()),
        gradingResult: z
          .object({
            namedScoreWeights: z.record(z.string(), z.number()).optional(),
          })
          .nullish(),
      }),
    ),
  }),
});

test('a row that promptfoo eval --retry-errors runs again gets the named scores of its file references with their wholes as weights, from defaultTest and from its own assert', async (t) => {
  // Arrange
  const source = (path: string) => new URL(path, import.meta.url).href;
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: {
      'package.json': '{"type":"module"}',
      'scorers.ts': `import { Recall } from '${source('../index.ts')}';
import { ExactMatch, PathMatches, TextVarsCase, TreeWalk } from '${source('../structured/index.ts')}';
import { AssertionModule, ScorerAssertion } from '${source('./index.ts')}';

export const scorers = new AssertionModule(import.meta.url, {
  exact_match: new ScorerAssertion(new ExactMatch(), {
    weight: 1,
    threshold: 1,
    comparer: new TreeWalk(),
    cases: new TextVarsCase(),
  }),
  key_recall_b: new ScorerAssertion(new Recall(new PathMatches()), {
    metric: 'key_recall',
    weight: 1,
    threshold: 0,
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
  defaultTest: { assert: scorers.assert('exact_match') },
  tests: [
    { vars: { q: 'a', expected: '{"a": 1}' } },
    { vars: { q: 'b', expected: '{"a": 1, "b": 2}' }, assert: scorers.assert('key_recall_b') },
  ],
};
`,
      // Answers every row with the expected record, but fails row b on its
      // first call. The record of b has two keys, so its key recall has the
      // whole 2.
      'provider.mjs': `import { existsSync, writeFileSync } from 'node:fs';

export default class {
  id() {
    return 'fails-b-once';
  }
  async callApi(prompt) {
    const failed = new URL('./failed-b', import.meta.url);
    if (prompt === 'b' && !existsSync(failed)) {
      writeFileSync(failed, '');
      return { error: 'the first call of b fails' };
    }
    return { output: prompt === 'b' ? '{"a": 1, "b": 2}' : '{"a": 1}' };
  }
}
`,
    },
  });
  const rows = async (file: string) => {
    await folder.run(['export', 'eval', 'latest', '--output', file], {
      signal: t.signal,
    });
    const exported = exportedEval.parse(JSON.parse(await folder.read(file)));
    return new Map(exported.results.results.map((row) => [row.vars.q, row]));
  };
  await folder.eval([], { signal: t.signal });
  const first = await rows('first.json');

  // Act
  await folder.run(
    ['eval', '--retry-errors', '--no-cache', '--no-table', '--no-progress-bar'],
    { signal: t.signal },
  );
  const retried = await rows('retried.json');

  // Assert
  assert.equal(
    first.get('b')?.error,
    'the first call of b fails',
    'Row b must fail on its first run, so that --retry-errors runs it again',
  );
  assert.deepEqual(
    retried.get('b')?.namedScores,
    { exact_match: 1, key_recall: 1 },
    'The retried row must get the score of each of its assertions',
  );
  assert.deepEqual(retried.get('b')?.gradingResult?.namedScoreWeights, {
    exact_match: 1,
    key_recall: 2,
  });
  assert.equal(retried.get('b')?.success, true);
  assert.deepEqual(retried.get('a')?.namedScores, { exact_match: 1 });
});

test('assert gives each name a promptfoo javascript assertion of JSON only: the weight, the threshold and a file reference to the function of the name in the module, and no metric', () => {
  const module = new AssertionModule('file:///evals/scorers.ts', {
    exact_match: new ScorerAssertion(new ExactMatch(), {
      weight: 2,
      threshold: 0.5,
      comparer: new TreeWalk(),
      cases: new TextVarsCase(),
    }),
    key_recall_text: new ScorerAssertion(new Recall(new PathMatches()), {
      metric: 'key_recall',
      weight: 0,
      threshold: 0,
      comparer: new TreeWalk(),
      cases: new TextVarsCase(),
    }),
  });

  const assertions = module.assert('key_recall_text', 'exact_match');

  assert.deepEqual(JSON.parse(JSON.stringify(assertions)), [
    {
      type: 'javascript',
      weight: 0,
      threshold: 0,
      value: 'file:///evals/scorers.ts:key_recall_text',
    },
    {
      type: 'javascript',
      weight: 2,
      threshold: 0.5,
      value: 'file:///evals/scorers.ts:exact_match',
    },
  ]);
  assert.deepEqual(
    ['{"a": 1}', '{"a": 2}'].map(
      (output) =>
        module.functions.exact_match(output, {
          vars: { expected: '{"a": 1}' },
        }).score,
    ),
    [1, 0],
  );
});

test('a config cannot list a scorer assertion as a promptfoo assertion, a scorer assertion has no name and may give a metric, assert takes only the names of its module, and functions has a function for each of them and for no other name', () => {
  const module = new AssertionModule('file:///evals/scorers.ts', {
    exact_match: new ScorerAssertion(new ExactMatch(), {
      weight: 1,
      threshold: 1,
      comparer: new TreeWalk(),
      cases: new TextVarsCase(),
    }),
  });
  type Not<Claim extends boolean> = Claim extends true ? false : true;
  type Names = Parameters<typeof module.assert>[number];
  const grade = module.functions.exact_match;
  type FunctionNames = keyof typeof module.functions;
  type Rule = ConstructorParameters<typeof ScorerAssertion>[1];

  type IsAssertion<T> = [T] extends [Assertion] ? true : false;
  type IsAllowed<Name extends string> = [Name] extends [Names] ? true : false;
  type HasFunction<Name extends string> = [Name] extends [FunctionNames]
    ? true
    : false;
  type MayBeMissing = [undefined] extends [typeof grade] ? true : false;
  type FirstIsScorer = [
    ConstructorParameters<typeof ScorerAssertion>[0],
  ] extends [Scorer<Comparison>]
    ? true
    : false;
  type MetricIsOptional = [undefined] extends [Rule['metric']] ? true : false;

  holds(true satisfies Not<IsAssertion<ScorerAssertion<Case, Comparison>>>);
  holds(true satisfies IsAssertion<ReturnType<typeof module.assert>[number]>);
  holds(true satisfies IsAllowed<'exact_match'>);
  holds(true satisfies Not<IsAllowed<'key_f1'>>);
  holds(true satisfies HasFunction<'exact_match'>);
  holds(true satisfies Not<HasFunction<'key_f1'>>);
  holds(true satisfies Not<MayBeMissing>);
  holds(true satisfies FirstIsScorer);
  holds(true satisfies MetricIsOptional);
});
