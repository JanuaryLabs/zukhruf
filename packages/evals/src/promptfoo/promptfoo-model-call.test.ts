import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { PromptfooModelCall, type PromptfooResult } from './index.ts';

// A row of promptfoo that answered in 1240 ms with the tokens and the cost
// of its call, from its cache or not, with the model that served it in the
// response's metadata.
const row = (cached: boolean): PromptfooResult => ({
  testIdx: 0,
  promptIdx: 0,
  provider: { id: 'openrouter:deepseek/deepseek-v4.1-flash' },
  vars: {},
  testCase: {},
  response: {
    output: 'an answer',
    cached,
    metadata: { servedModel: 'deepseek/deepseek-v4.1-flash-20261120' },
  },
  failureReason: 0,
  latencyMs: 1240,
  namedScores: {},
  cost: 0.01,
  tokenUsage: {
    prompt: 10,
    completion: 5,
    completionDetails: { cacheReadInputTokens: 3 },
  },
});

// The host reads the model it asked for from the provider id and the model
// that served the answer from where its provider writes it.
const call = new PromptfooModelCall({
  requestModel: (result) => result.provider.id?.split(':')[1] ?? '',
  responseModel: (result) => {
    const model = result.response?.metadata?.['servedModel'];
    return typeof model === 'string' ? model : undefined;
  },
});

void test.each(
  [
    {
      name: 'a new call has its latency, the models the host reads and the usage of the row, and is the one model call of the answer',
      result: row(false),
      expected: {
        replayed: false,
        latencyMs: 1240,
        requestModel: 'deepseek/deepseek-v4.1-flash',
        responseModel: 'deepseek/deepseek-v4.1-flash-20261120',
        usage: { input: 10, output: 5, cachedInput: 3, cost: 0.01 },
      },
    },
    {
      name: 'a replay has no latency, keeps the models and the usage of the call that first gave its answer, and is the one model call of the answer',
      result: row(true),
      expected: {
        replayed: true,
        requestModel: 'deepseek/deepseek-v4.1-flash',
        responseModel: 'deepseek/deepseek-v4.1-flash-20261120',
        usage: { input: 10, output: 5, cachedInput: 3, cost: 0.01 },
      },
    },
  ],
  ({ name, result, expected }) =>
    test(name, () => {
      assert.deepEqual(call.from(result), {
        call: expected,
        calls: [expected],
      });
    }),
);

test('a row with no tokens and no cost has no usage, and a response that names no model has no response model', () => {
  const result: PromptfooResult = {
    ...row(false),
    response: { output: 'an answer' },
    cost: 0,
    tokenUsage: { prompt: 0, completion: 0 },
  };

  const { call: read } = call.from(result);

  assert.deepEqual(
    { usage: read.usage, responseModel: read.responseModel },
    { usage: undefined, responseModel: undefined },
  );
});
