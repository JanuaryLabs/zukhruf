import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  type AfterAllExtensionHookContext,
  type EvaluateResult,
  ResultFailureReason,
} from 'promptfoo';
import { z } from 'zod';

import { Linear, PercentileInterval } from '@zukhruf/statistics';
import { PromptfooFolder } from '@zukhruf/testing/promptfoo';

import { Bootstrap, type ModelCall, Ratio, RunLog } from '../index.ts';
import type { Calls } from '../scoring/run-log.ts';
import { TextVarsCase } from '../structured/index.ts';
import {
  PromptfooCall,
  PromptfooModelCall,
  type PromptfooReaders,
  type PromptfooResult,
  PromptfooSamples,
  UnscoredAnswerError,
} from './index.ts';

// The readers of these tests: the test id is the var q, the case is the
// expected value of the vars with weight 1, the answer is the output, and the
// call is a model call that asked for one model and whose row names no
// response model, the one model call of its answer.
const readers: PromptfooReaders<
  unknown,
  { readonly expected: unknown; readonly weight: number },
  Calls<ModelCall>
> = {
  test: (result) => String(result.vars['q']),
  cases: { from: (vars) => ({ expected: vars['expected'], weight: 1 }) },
  answer: (output) => output,
  call: new PromptfooModelCall({
    requestModel: () => 'deepseek/deepseek-v4.1-flash',
    responseModel: () => undefined,
  }),
};

// The rows that an afterAll extension wrote, with the fields that the samples
// read and every other field of promptfoo as it is.
const resultRows: z.ZodType<PromptfooResult[]> = z.array(
  z.looseObject({
    testIdx: z.number(),
    promptIdx: z.number(),
    provider: z.looseObject({
      id: z.string().exactOptional(),
      label: z.string().exactOptional(),
    }),
    repeatIndex: z.number().exactOptional(),
    vars: z.record(z.string(), z.unknown()),
    testCase: z.looseObject({
      description: z.string().optional(),
      metadata: z.record(z.string(), z.unknown()).optional(),
    }),
    response: z
      .looseObject({
        output: z.unknown().optional(),
        cached: z.boolean().exactOptional(),
        metadata: z.record(z.string(), z.unknown()).exactOptional(),
      })
      .exactOptional(),
    error: z.string().nullish(),
    failureReason: z.number(),
    latencyMs: z.number(),
    namedScores: z.record(z.string(), z.number()),
    gradingResult: z
      .looseObject({
        reason: z.string(),
        namedScoreWeights: z
          .record(z.string(), z.number())
          .nullable()
          .exactOptional(),
      })
      .nullable()
      .exactOptional(),
    cost: z.number().exactOptional(),
    tokenUsage: z
      .looseObject({
        prompt: z.number().optional(),
        completion: z.number().optional(),
        completionDetails: z
          .looseObject({ cacheReadInputTokens: z.number().optional() })
          .optional(),
      })
      .exactOptional(),
  }),
);

// The files of a promptfoo eval with the provider given as the body of its
// callApi(prompt), on a test for each q of `tests`, each scored by a
// ScorerAssertion of the recall against its expected value. `assertion` is
// the body of the assertion module's function (output, context), which
// grades with `grade` by default.
function evaluation({
  callApi,
  tests,
  assertion = 'return grade(output, context);',
  prompts = ['{{q}}'],
  extensions = [],
}: {
  readonly callApi: string;
  readonly assertion?: string;
  readonly tests: readonly {
    readonly q: string;
    readonly expected: unknown;
    readonly metadata?: Readonly<Record<string, unknown>>;
  }[];
  readonly prompts?: readonly string[];
  readonly extensions?: readonly string[];
}): Record<string, string> {
  const source = (path: string) => new URL(path, import.meta.url).href;
  return {
    'package.json': '{"type":"module"}',
    'assertion.ts': `import { Recall } from '${source('../index.ts')}';
import { ValueVarsCase, TreeWalk, ValueMatches } from '${source('../structured/index.ts')}';
import { ScorerAssertion } from '${source('./index.ts')}';

const grade = new ScorerAssertion(new Recall(new ValueMatches()), {
  weight: 1,
  threshold: 0,
  comparer: new TreeWalk(),
  cases: new ValueVarsCase(),
}).grade('recall');

export default (output: unknown, context: { vars: Record<string, unknown> }) => {
  ${assertion}
};
`,
    'provider.ts': `import { FailedCall } from '${source('./index.ts')}';

export default class {
  id() {
    return 'provider';
  }
  async callApi(prompt: string) {
    void FailedCall;
    ${callApi}
  }
}
`,
    'promptfooconfig.ts': `export default {
  prompts: ${JSON.stringify(prompts)},
  providers: ['file://provider.ts'],
  extensions: ${JSON.stringify(extensions)},
  tests: ${JSON.stringify(
    tests.map(({ q, expected, metadata }) => ({
      vars: { q, expected },
      ...(metadata === undefined ? {} : { metadata }),
      assert: [{ type: 'javascript', value: 'file://assertion.ts' }],
    })),
  )},
};
`,
  };
}

test('an answered row is a sample with its case, its answer, its ratios, its metadata and the usage of its call, which is the one model call of the answer', async (t) => {
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: evaluation({
      callApi: `return {
        output: '{"a": 1}',
        tokenUsage: {
          prompt: 10,
          completion: 5,
          total: 15,
          completionDetails: { cacheReadInputTokens: 3 },
        },
        cost: 0.01,
      };`,
      tests: [
        {
          q: 'a',
          expected: { a: 1, b: 2 },
          // An object in the metadata is not a fact that a page can show.
          metadata: {
            labels: 4,
            split: 'tuning',
            source: { file: 'pages.jsonl' },
          },
        },
      ],
    }),
  });
  const summary = await folder.eval([], { signal: t.signal });
  const [row] = summary.results;
  assert.ok(row);

  const [sample] = [
    ...new PromptfooSamples(summary.results, {
      ...readers,
      cases: { from: (vars) => ({ expected: vars['expected'], weight: 3 }) },
    }),
  ];

  assert.ok(sample);
  assert.deepEqual(
    {
      test: sample.test,
      epoch: sample.epoch,
      case: sample.case,
      outcome: sample.outcome,
      answer: sample.answer,
      ratios: sample.scorecard.ratios,
      metadata: sample.metadata,
      call: sample.call,
      calls: sample.calls,
    },
    {
      test: 'a',
      epoch: 0,
      case: { expected: { a: 1, b: 2 }, weight: 3 },
      outcome: 'answered',
      answer: '{"a": 1}',
      // One of the two expected values is stated.
      ratios: new Map([['recall', new Ratio(1, 2)]]),
      metadata: { labels: 4, split: 'tuning' },
      call: {
        replayed: false,
        latencyMs: row.latencyMs,
        requestModel: 'deepseek/deepseek-v4.1-flash',
        responseModel: undefined,
        usage: { input: 10, output: 5, cachedInput: 3, cost: 0.01 },
      },
      calls: [
        {
          replayed: false,
          latencyMs: row.latencyMs,
          requestModel: 'deepseek/deepseek-v4.1-flash',
          responseModel: undefined,
          usage: { input: 10, output: 5, cachedInput: 3, cost: 0.01 },
        },
      ],
    },
  );
});

test('a row whose provider answered with a FailedCall is a failed sample with the reason', async (t) => {
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: evaluation({
      callApi: `return new FailedCall('the call timed out').response();`,
      tests: [{ q: 'a', expected: { a: 1 } }],
    }),
  });
  const summary = await folder.eval([], { signal: t.signal });

  const [sample] = [...new PromptfooSamples(summary.results, readers)];

  assert.ok(sample);
  assert.deepEqual(
    {
      outcome: sample.outcome,
      answer: sample.answer,
      error: sample.outcome === 'failed' ? sample.error : undefined,
    },
    { outcome: 'failed', answer: null, error: 'the call timed out' },
  );
});

test('the repeats of a test are its epochs, in the order of the tests and then of the epochs, whatever the order of the rows', async (t) => {
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: evaluation({
      callApi: `return { output: '{"a": 1}' };`,
      tests: [
        { q: 'a', expected: { a: 1 } },
        { q: 'b', expected: { a: 1 } },
      ],
    }),
  });
  const summary = await folder.eval(['--repeat', '2'], { signal: t.signal });

  const samples = [
    ...new PromptfooSamples(summary.results.toReversed(), readers),
  ];

  // The provider measured no tokens, so no answer has a usage.
  assert.deepEqual(
    samples.map(({ test, epoch, call }) => [test, epoch, call.usage]),
    [
      ['a', 0, undefined],
      ['a', 1, undefined],
      ['b', 0, undefined],
      ['b', 1, undefined],
    ],
  );
});

test('a row that the provider replayed keeps the usage that the provider gave, a replay with no tokens and no cost has no usage, and each replay is the one model call of its answer', async (t) => {
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: evaluation({
      callApi: `if (prompt === 'a')
        return { output: '{"a": 1}', cached: true, tokenUsage: { prompt: 10, completion: 5, total: 15 }, cost: 0.01 };
      if (prompt === 'b')
        return { output: '{"a": 1}', cached: true, tokenUsage: { cached: 15, total: 15 } };
      return { output: '{"a": 1}', cached: true, tokenUsage: { cached: 15, total: 15 }, cost: 0.02 };`,
      tests: [
        { q: 'a', expected: { a: 1 } },
        { q: 'b', expected: { a: 1 } },
        { q: 'c', expected: { a: 1 } },
      ],
    }),
  });
  const summary = await folder.eval([], { signal: t.signal });

  const samples = [...new PromptfooSamples(summary.results, readers)];

  assert.deepEqual(
    samples.map(({ test, call }) => [test, call]),
    [
      [
        'a',
        {
          replayed: true,
          requestModel: 'deepseek/deepseek-v4.1-flash',
          responseModel: undefined,
          usage: { input: 10, output: 5, cachedInput: 0, cost: 0.01 },
        },
      ],
      [
        'b',
        {
          replayed: true,
          requestModel: 'deepseek/deepseek-v4.1-flash',
          responseModel: undefined,
          usage: undefined,
        },
      ],
      [
        'c',
        {
          replayed: true,
          requestModel: 'deepseek/deepseek-v4.1-flash',
          responseModel: undefined,
          usage: { input: 0, output: 0, cachedInput: 0, cost: 0.02 },
        },
      ],
    ],
  );
  assert.deepEqual(
    samples.map(({ calls }) => calls),
    samples.map(({ call }) => [call]),
  );
});

test('the call of each sample has the model that the host reads from its row, a replay too, and none where the host reads none, though the row has a model under another key', async (t) => {
  // Arrange
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: evaluation({
      callApi: `if (prompt === 'a')
        return { output: '{"a": 1}', metadata: { servedModel: 'deepseek/deepseek-v4.1-flash' } };
      if (prompt === 'b')
        return { output: '{"a": 1}', cached: true, metadata: { servedModel: 'anthropic/claude-haiku-5-5' } };
      return { output: '{"a": 1}', metadata: { model: 'openai/gpt-6.1' } };`,
      tests: [
        { q: 'a', expected: { a: 1 } },
        { q: 'b', expected: { a: 1 } },
        { q: 'c', expected: { a: 1 } },
      ],
    }),
  });
  const summary = await folder.eval([], { signal: t.signal });

  // Act
  const samples = [
    ...new PromptfooSamples(summary.results, {
      ...readers,
      call: new PromptfooModelCall({
        requestModel: () => 'deepseek/deepseek-v4.1-flash',
        // The host's provider writes the response model under servedModel.
        responseModel: (result) => {
          const model = result.response?.metadata?.['servedModel'];
          return typeof model === 'string' ? model : undefined;
        },
      }),
    }),
  ];

  // Assert
  assert.deepEqual(
    samples.map(({ test, call }) => [test, call.replayed, call.responseModel]),
    [
      ['a', false, 'deepseek/deepseek-v4.1-flash'],
      ['b', true, 'anthropic/claude-haiku-5-5'],
      ['c', false, undefined],
    ],
  );
});

test('the ratio of sums of the samples is the number that promptfoo gives the run', async (t) => {
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: evaluation({
      callApi: `return { output: prompt === 'a' ? '{"a": 1}' : '{"b": 9}' };`,
      tests: [
        { q: 'a', expected: { a: 1, b: 2 } },
        { q: 'b', expected: { a: 1, b: 2, c: 3 } },
      ],
    }),
  });
  const summary = await folder.eval([], { signal: t.signal });
  const log = new RunLog(
    {
      id: 'eval',
      label: 'provider',
      createdAt: new Date(0),
    },
    new PromptfooSamples(summary.results, readers),
  );
  let draw = 0;
  const bootstrap = new Bootstrap({
    nResamples: 1,
    // Draw each test once, in order: the resample is the run itself.
    randomIndex: () => draw++,
    interval: new PercentileInterval({ low: 0, high: 1, method: new Linear() }),
  });

  const interval = bootstrap.interval(log.experiment(), 'recall');

  const [prompt] = summary.prompts;
  assert.ok(prompt);
  // a states 1 of 2 values and b none of 3: 1 / 5.
  assert.deepEqual(
    [interval?.low, interval?.high],
    [
      prompt.metrics?.namedScores['recall'] ?? Number.NaN,
      prompt.metrics?.namedScores['recall'] ?? Number.NaN,
    ].map(
      (score) =>
        score / (prompt.metrics?.namedScoreWeights?.['recall'] ?? Number.NaN),
    ),
  );
  assert.equal(interval?.low, 1 / 5);
});

test('each assertion stores the whole that its scorer gave, and Experiment weighs each test by the weight of its case once', async (t) => {
  // Arrange
  const source = (path: string) => new URL(path, import.meta.url).href;
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: {
      'package.json': '{"type":"module"}',
      'assertion.ts': `import { Recall } from '${source('../index.ts')}';
import { ExactMatch, TextVarsCase, TreeWalk, ValueMatches } from '${source('../structured/index.ts')}';
import { AssertionModule, ScorerAssertion } from '${source('./index.ts')}';

const cases = new TextVarsCase();
export const module = new AssertionModule(import.meta.url, {
  recall: new ScorerAssertion(new Recall(new ValueMatches()), { weight: 1, threshold: 0, comparer: new TreeWalk(), cases }),
  exact: new ScorerAssertion(new ExactMatch(), { weight: 1, threshold: 0, comparer: new TreeWalk(), cases }),
});
export default module.functions;
`,
      'provider.ts': `export default class {
  id() {
    return 'provider';
  }
  async callApi(prompt: string) {
    return { output: prompt === 'one' ? '{"a": 1}' : '{"a": 1, "b": 9}' };
  }
}
`,
      'promptfooconfig.ts': `import { module } from './assertion.ts';

export default {
  prompts: ['{{q}}'],
  providers: ['file://provider.ts'],
  defaultTest: {
    assert: module.assert('recall', 'exact'),
  },
  tests: [
    { vars: { q: 'one', expected: '{"a": 1}', weight: 1 } },
    { vars: { q: 'three', expected: '{"a": 1, "b": 2}', weight: 3 } },
  ],
};
`,
    },
  });
  const summary = await folder.eval([], { signal: t.signal });

  // Act
  const experiment = new RunLog(
    {
      id: 'eval',
      label: 'provider',
      createdAt: new Date(0),
    },
    new PromptfooSamples(summary.results, {
      test: (result) => String(result.vars['q']),
      cases: new TextVarsCase(),
      answer: (output) => output,
      call: new PromptfooCall(),
    }),
  ).experiment();

  // Assert
  assert.deepEqual(
    summary.results
      .toSorted((a, b) => a.testIdx - b.testIdx)
      .map((row) => row.gradingResult?.namedScoreWeights),
    [
      { recall: 1, exact: 1 },
      { recall: 2, exact: 1 },
    ],
    'Each stored weight must be the whole of the scorer, with no case weight',
  );
  // one states 1 of 1 value at weight 1, three 1 of 2 at weight 3:
  // (1·1 + 1·3) / (1·1 + 2·3) = 4/7. The exact match: (1·1 + 0·3) / (1 + 3).
  assert.deepEqual(
    [experiment.total('recall').ratio, experiment.total('exact').ratio],
    [new Ratio(4, 7), new Ratio(1, 4)],
  );
});

test('the rows of two prompts are refused, since a run of two providers is two logs', async (t) => {
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: evaluation({
      callApi: `return { output: '{"a": 1}' };`,
      tests: [{ q: 'a', expected: { a: 1 } }],
      prompts: ['{{q}}', 'again {{q}}'],
    }),
  });
  const summary = await folder.eval([], { signal: t.signal });

  assert.throws(() => new PromptfooSamples(summary.results, readers), {
    name: 'RangeError',
    message: 'The samples of a run are the rows of one prompt. Prompts: 0, 1',
  });
});

test('a run whose error rows were neither retried nor graded is refused, and the error names each of their tests', async (t) => {
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: evaluation({
      callApi: `if (prompt !== 'a') throw new Error('401 Unauthorized');
      return { output: '{"a": 1}' };`,
      tests: [
        { q: 'a', expected: { a: 1 } },
        { q: 'b', expected: { a: 1 } },
        { q: 'c', expected: { a: 1 } },
      ],
    }),
  });
  const summary = await folder.eval([], { signal: t.signal });

  assert.throws(
    () => new PromptfooSamples(summary.results, readers),
    (error: unknown) =>
      error instanceof RangeError &&
      error.message.startsWith(
        'A run with an error row that no hook graded was not retried; run promptfoo eval with --retry-errors. Errors: b (epoch 0): ',
      ) &&
      error.message.includes(', c (epoch 0): ') &&
      error.message.includes('401 Unauthorized'),
  );
});

test('a run in which an assertion threw is refused with an UnscoredAnswerError that holds each test and epoch it threw on, with the reason promptfoo wrote', async (t) => {
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: evaluation({
      callApi: `return { output: '{"a": 1}' };`,
      assertion: `if (context.vars['q'] === 'b') throw new Error('the scorer broke');
    return grade(output, context);`,
      tests: [
        { q: 'a', expected: { a: 1 } },
        { q: 'b', expected: { a: 1 } },
      ],
    }),
  });
  const summary = await folder.eval(['--repeat', '2'], { signal: t.signal });

  const read = () => new PromptfooSamples(summary.results, readers);

  assert.throws(read, UnscoredAnswerError);
  assert.throws(read, {
    message:
      'A run with answers that no assertion scored has no score for their tests: an assertion threw or failed without a score; fix the assertion and run promptfoo eval again. Unscored: b (epoch 0): Custom function threw error: the scorer broke, b (epoch 1): Custom function threw error: the scorer broke',
    tests: [
      {
        test: 'b',
        epoch: 0,
        reason: 'Custom function threw error: the scorer broke',
      },
      {
        test: 'b',
        epoch: 1,
        reason: 'Custom function threw error: the scorer broke',
      },
    ],
  });
});

test('a run in which an assertion returned false with no score is refused with an UnscoredAnswerError that holds the test, with the reason promptfoo wrote', async (t) => {
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: evaluation({
      callApi: `return { output: '{"a": 1}' };`,
      assertion: `if (context.vars['q'] === 'b') return false;
    return grade(output, context);`,
      tests: [
        { q: 'a', expected: { a: 1 } },
        { q: 'b', expected: { a: 1 } },
      ],
    }),
  });
  const summary = await folder.eval([], { signal: t.signal });

  const read = () => new PromptfooSamples(summary.results, readers);

  assert.throws(read, UnscoredAnswerError);
  assert.throws(read, {
    tests: [
      {
        test: 'b',
        epoch: 0,
        reason: 'Custom function returned false\nfile://assertion.ts',
      },
    ],
  });
});

test('a row whose assertion failed on its scores is an answered sample with those scores, and a row whose assertion passed with no score is one with no scores', async (t) => {
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: evaluation({
      callApi: `return { output: '{"a": 1}' };`,
      assertion: `if (context.vars['q'] === 'c') return true;
    const graded = grade(output, context);
    return context.vars['q'] === 'b' ? { ...graded, pass: false, reason: 'below the bar' } : graded;`,
      tests: [
        { q: 'a', expected: { a: 1 } },
        { q: 'b', expected: { a: 1, b: 2 } },
        { q: 'c', expected: { a: 1 } },
      ],
    }),
  });
  const summary = await folder.eval([], { signal: t.signal });

  const samples = [...new PromptfooSamples(summary.results, readers)];

  assert.deepEqual(
    summary.results.map(({ vars, failureReason }) => [
      vars['q'],
      failureReason,
    ]),
    [
      ['a', ResultFailureReason.NONE],
      ['b', ResultFailureReason.ASSERT],
      ['c', ResultFailureReason.NONE],
    ],
  );
  assert.deepEqual(
    samples.map(({ test, outcome, scorecard }) => [
      test,
      outcome,
      scorecard.ratios,
    ]),
    [
      ['a', 'answered', new Map([['recall', new Ratio(1, 1)]])],
      ['b', 'answered', new Map([['recall', new Ratio(1, 2)]])],
      ['c', 'answered', new Map()],
    ],
  );
});

test('after --retry-errors, the stale error row of each retried epoch gives way to its retried row', async (t) => {
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: {
      ...evaluation({
        // The call of b fails until the run of --retry-errors, as a 503 would.
        callApi: `if (prompt === 'b' && !process.argv.includes('--retry-errors')) throw new Error('503 Service Unavailable');
    return { output: '{"a": 1}' };`,
        tests: [
          { q: 'a', expected: { a: 1 } },
          { q: 'b', expected: { a: 1 } },
        ],
        extensions: ['file://extension.ts:afterAll'],
      }),
      'extension.ts': `import { writeFileSync } from 'node:fs';

// afterAll gets every row of the eval, after a retry the stale error rows too.
export async function afterAll(context: { results: unknown[] }) {
  writeFileSync('after-all.json', JSON.stringify(context.results));
}
`,
    },
  });
  await folder.eval(['--repeat', '2'], { signal: t.signal });
  await folder.eval(['--retry-errors'], { signal: t.signal });
  const rows = resultRows.parse(
    JSON.parse(await folder.read('after-all.json')),
  );

  const samples = [...new PromptfooSamples(rows, readers)];

  assert.ok(
    rows.filter((row) => row.vars['q'] === 'b').length > 1,
    'afterAll of the retry got the stale row of b beside its retried row',
  );
  assert.deepEqual(
    samples.map(({ test, epoch, outcome }) => [test, epoch, outcome]),
    [
      ['a', 0, 'answered'],
      ['a', 1, 'answered'],
      ['b', 0, 'answered'],
      ['b', 1, 'answered'],
    ],
  );
});

// The second form of a failed call (ADR 0005): an afterEach hook grades each
// error row on the answer null and copies its named scores, as SOB's
// failed-answer.ts of offers-evals does. A test adds its afterAll.
const gradingHook = `import { writeFileSync } from 'node:fs';
import { ResultFailureReason, assertions } from '${import.meta.resolve('promptfoo')}';
import { FailedCall } from '${new URL('./index.ts', import.meta.url).href}';

export async function afterEach({ test, result }) {
  if (result.failureReason !== ResultFailureReason.ERROR) return;
  const graded = await assertions.runAssertions({
    test,
    providerResponse: { output: FailedCall.answer },
    vars: test.vars,
  });
  Object.assign(result.namedScores, graded.namedScores);
}
`;

test('an error row that an afterEach hook graded is a failed sample with its error and its scores, each of the weight 1 that promptfoo gives it', async (t) => {
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: {
      ...evaluation({
        callApi: `if (prompt === 'b') return { error: '503 Service Unavailable' };
      return { output: '{"a": 1}' };`,
        tests: [
          { q: 'a', expected: { a: 1 } },
          { q: 'b', expected: { a: 1, b: 2 } },
        ],
        extensions: ['file://extension.ts:afterEach'],
      }),
      'extension.ts': gradingHook,
    },
  });
  const summary = await folder.eval([], { signal: t.signal });

  const samples = [...new PromptfooSamples(summary.results, readers)];

  assert.deepEqual(
    samples.map((sample) => ({
      test: sample.test,
      outcome: sample.outcome,
      answer: sample.answer,
      error: sample.outcome === 'failed' ? sample.error : undefined,
      ratios: sample.scorecard.ratios,
    })),
    [
      {
        test: 'a',
        outcome: 'answered',
        answer: '{"a": 1}',
        error: undefined,
        ratios: new Map([['recall', new Ratio(1, 1)]]),
      },
      {
        test: 'b',
        outcome: 'failed',
        answer: null,
        error: '503 Service Unavailable',
        // The answer null states none of the two values, and promptfoo
        // weighs the score of the hook 1, not 2.
        ratios: new Map([['recall', new Ratio(0, 1)]]),
      },
    ],
  );
  const [prompt] = summary.prompts;
  assert.ok(prompt);
  assert.equal(
    (prompt.metrics?.namedScores['recall'] ?? Number.NaN) /
      (prompt.metrics?.namedScoreWeights?.['recall'] ?? Number.NaN),
    1 / 2,
  );
});

test('after --retry-errors, the graded error row of a failed call gives way to the row of the call that answered', async (t) => {
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: {
      ...evaluation({
        // The call of b fails until the run of --retry-errors, as a 503 would.
        callApi: `if (prompt === 'b' && !process.argv.includes('--retry-errors')) return { error: '503 Service Unavailable' };
    return { output: '{"a": 1}' };`,
        tests: [
          { q: 'a', expected: { a: 1 } },
          { q: 'b', expected: { a: 1 } },
        ],
        extensions: [
          'file://extension.ts:afterEach',
          'file://extension.ts:afterAll',
        ],
      }),
      'extension.ts': `${gradingHook}
export async function afterAll(context) {
  writeFileSync('after-all.json', JSON.stringify(context.results));
}
`,
    },
  });
  await folder.eval([], { signal: t.signal });
  await folder.eval(['--retry-errors'], { signal: t.signal });
  const rows = resultRows.parse(
    JSON.parse(await folder.read('after-all.json')),
  );

  const samples = [...new PromptfooSamples(rows, readers)];

  assert.ok(
    rows.some(
      (row) =>
        row.vars['q'] === 'b' &&
        row.failureReason === ResultFailureReason.ERROR &&
        row.namedScores['recall'] === 0,
    ),
    'afterAll of the retry got the graded error row of b beside its retried row',
  );
  assert.deepEqual(
    samples.map(({ test, outcome, scorecard }) => [
      test,
      outcome,
      scorecard.ratios,
    ]),
    [
      ['a', 'answered', new Map([['recall', new Ratio(1, 1)]])],
      ['b', 'answered', new Map([['recall', new Ratio(1, 1)]])],
    ],
  );
});

test('after --retry-errors, the call of a retried test has the model that the host reads from the retried row, not from the stale error row', async (t) => {
  // Arrange
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: {
      ...evaluation({
        // The call of a fails on another model until the run of
        // --retry-errors, as a 503 of one upstream would.
        callApi: `if (!process.argv.includes('--retry-errors')) return { error: '503 Service Unavailable', metadata: { servedModel: 'openai/gpt-6.1' } };
    return { output: '{"a": 1}', metadata: { servedModel: 'deepseek/deepseek-v4.1-flash' } };`,
        tests: [{ q: 'a', expected: { a: 1 } }],
        extensions: [
          'file://extension.ts:afterEach',
          'file://extension.ts:afterAll',
        ],
      }),
      'extension.ts': `${gradingHook}
export async function afterAll(context) {
  writeFileSync('after-all.json', JSON.stringify(context.results));
}
`,
    },
  });
  await folder.eval([], { signal: t.signal });
  await folder.eval(['--retry-errors'], { signal: t.signal });
  const rows = resultRows.parse(
    JSON.parse(await folder.read('after-all.json')),
  );
  const responseModel = (result: PromptfooResult) => {
    const model = result.response?.metadata?.['servedModel'];
    return typeof model === 'string' ? model : undefined;
  };

  // Act
  const [sample] = [
    ...new PromptfooSamples(rows, {
      ...readers,
      call: new PromptfooModelCall({
        requestModel: () => 'deepseek/deepseek-v4.1-flash',
        responseModel,
      }),
    }),
  ];

  // Assert
  assert.deepEqual(
    rows
      .map((row) => [row.failureReason, responseModel(row)] as const)
      .toSorted(([a], [b]) => a - b),
    [
      [ResultFailureReason.NONE, 'deepseek/deepseek-v4.1-flash'],
      [ResultFailureReason.ERROR, 'openai/gpt-6.1'],
    ],
    'afterAll of the retry got the stale error row, with its model, beside the retried row',
  );
  assert.equal(sample?.call.responseModel, 'deepseek/deepseek-v4.1-flash');
});

test('the rows that promptfoo hands an afterAll extension, an answered row and a graded error row, are its samples as they are', async (t) => {
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: {
      ...evaluation({
        callApi: `if (prompt === 'b') return { error: '503 Service Unavailable' };
    return { output: '{"a": 1}' };`,
        tests: [
          { q: 'a', expected: { a: 1 } },
          { q: 'b', expected: { a: 1, b: 2 } },
        ],
        extensions: [
          'file://extension.ts:afterEach',
          'file://extension.ts:afterAll',
        ],
      }),
      // afterAll reads context.results as promptfoo holds them, before JSON
      // drops a key whose value is undefined.
      'extension.ts': `${gradingHook}
import { PromptfooCall, PromptfooSamples } from '${new URL('./index.ts', import.meta.url).href}';

export async function afterAll(context) {
  const samples = new PromptfooSamples(context.results, {
    test: (result) => String(result.vars.q),
    cases: { from: (vars) => ({ expected: vars.expected, weight: 1 }) },
    answer: (output) => output,
    call: new PromptfooCall(),
  });
  writeFileSync(
    'samples.json',
    JSON.stringify({
      undefinedErrors: context.results.filter(
        (result) => Object.hasOwn(result, 'error') && result.error === undefined,
      ).length,
      samples: [...samples].map((sample) => ({
        test: sample.test,
        outcome: sample.outcome,
        answer: sample.answer,
        error: sample.outcome === 'failed' ? sample.error : null,
        ratios: [...sample.scorecard.ratios].map(([name, { part, whole }]) => [name, part, whole]),
      })),
    }),
  );
}
`,
    },
  });
  await folder.eval([], { signal: t.signal });

  const written: unknown = JSON.parse(await folder.read('samples.json'));

  assert.deepEqual(written, {
    // The answered row of a holds the key error with the value undefined.
    undefinedErrors: 1,
    samples: [
      {
        test: 'a',
        outcome: 'answered',
        answer: '{"a": 1}',
        error: null,
        ratios: [['recall', 1, 1]],
      },
      {
        test: 'b',
        outcome: 'failed',
        answer: null,
        error: '503 Service Unavailable',
        ratios: [['recall', 0, 1]],
      },
    ],
  });
});

test("promptfoo's own rows, of evaluate and of an afterAll extension, are the input of the samples", () => {
  // typecheck proves this test: promptfoo's types, under
  // exactOptionalPropertyTypes, must be assignable with no cast, and a reader
  // reads the test's description, promptfoo's own test id.
  const described: PromptfooReaders<
    unknown,
    { readonly expected: unknown; readonly weight: number },
    Calls<ModelCall>
  > = { ...readers, test: (result) => result.testCase.description ?? '' };
  const inputs = [
    (results: EvaluateResult[]) => new PromptfooSamples(results, readers),
    (context: AfterAllExtensionHookContext) =>
      new PromptfooSamples(context.results, readers),
    (results: EvaluateResult[]) => new PromptfooSamples(results, described),
  ];

  assert.equal(inputs.length, 3);
});

// The guards below read rows that promptfoo does not write for one run, so
// each test builds them from a row that promptfoo wrote.

test('two rows of one test that are not errors are refused, since promptfoo does not tell which is the newest', async (t) => {
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: evaluation({
      callApi: `return { output: '{"a": 1}' };`,
      tests: [{ q: 'a', expected: { a: 1 } }],
    }),
  });
  const summary = await folder.eval([], { signal: t.signal });
  const [row] = summary.results;
  assert.ok(row);

  assert.throws(() => new PromptfooSamples([row, { ...row }], readers), {
    name: 'RangeError',
    message:
      'Test 0 (epoch 0) has 2 rows, and promptfoo does not tell which is the newest',
  });
});

test('two error rows of one test with other scores are refused, since promptfoo does not tell which is the newest', async (t) => {
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: evaluation({
      callApi: `throw new Error('503 Service Unavailable');`,
      tests: [{ q: 'a', expected: { a: 1 } }],
    }),
  });
  const summary = await folder.eval([], { signal: t.signal });
  const [row] = summary.results;
  assert.ok(row);

  assert.throws(
    () =>
      new PromptfooSamples(
        [row, { ...row, namedScores: { recall: 0.5 } }],
        readers,
      ),
    {
      name: 'RangeError',
      message:
        'Test 0 (epoch 0) has 2 rows, and promptfoo does not tell which is the newest',
    },
  );
});

test('a graded error row with no error is refused, since promptfoo writes the error of each error row', async (t) => {
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: {
      ...evaluation({
        callApi: `return { error: '503 Service Unavailable' };`,
        tests: [{ q: 'a', expected: { a: 1 } }],
        extensions: ['file://extension.ts:afterEach'],
      }),
      'extension.ts': gradingHook,
    },
  });
  const summary = await folder.eval([], { signal: t.signal });
  const [row] = summary.results;
  assert.ok(row);

  assert.throws(
    () => new PromptfooSamples([{ ...row, error: null }], readers),
    { name: 'RangeError', message: 'The error row of test a has no error' },
  );
});

test('a score with no weight is refused, since promptfoo writes the weight of each score', async (t) => {
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: evaluation({
      callApi: `return { output: '{"a": 1}' };`,
      tests: [{ q: 'a', expected: { a: 1 } }],
    }),
  });
  const summary = await folder.eval([], { signal: t.signal });
  const [row] = summary.results;
  assert.ok(row?.gradingResult);
  const unweighted = {
    ...row,
    gradingResult: { ...row.gradingResult, namedScoreWeights: {} },
  };

  assert.throws(() => new PromptfooSamples([unweighted], readers), {
    name: 'RangeError',
    message: 'Score recall of test a has no weight in namedScoreWeights',
  });
});
