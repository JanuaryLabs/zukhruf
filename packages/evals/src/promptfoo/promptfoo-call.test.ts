import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { PromptfooCall, type PromptfooResult } from './index.ts';

// A row of promptfoo that answered in 1240 ms, from its cache or not.
const row = (cached: boolean | undefined): PromptfooResult => ({
  testIdx: 0,
  promptIdx: 0,
  provider: { id: 'provider' },
  vars: {},
  testCase: {},
  response: cached === undefined ? { output: 'an answer' } : { cached },
  failureReason: 0,
  latencyMs: 1240,
  namedScores: {},
});

void test.each(
  [
    {
      name: 'a row that promptfoo answered from its cache is a replay, with no latency',
      result: row(true),
      call: { replayed: true },
    },
    {
      name: 'a row that promptfoo did not cache is a new call that took its latency',
      result: row(false),
      call: { replayed: false, latencyMs: 1240 },
    },
    {
      name: 'a row whose response does not say cached is a new call that took its latency',
      result: row(undefined),
      call: { replayed: false, latencyMs: 1240 },
    },
  ],
  ({ name, result, call }) =>
    test(name, () => {
      assert.deepEqual(new PromptfooCall().from(result), { call });
    }),
);
