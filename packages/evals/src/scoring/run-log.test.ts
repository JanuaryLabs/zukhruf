import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Linear, PercentileInterval } from '@zukhruf/statistics';

import {
  Bootstrap,
  type Call,
  type ModelCall,
  Ratio,
  RunLog,
  RunPair,
  type Sample,
  type Weighted,
} from '../index.ts';
import type { Calls } from './run-log.ts';

const info = {
  id: 'eval-1',
  label: 'model',
  createdAt: new Date(0),
};

test('the experiment of a log holds the ratio, the epoch and the weight of each sample, failed samples too', () => {
  const answered = (
    testId: string,
    epoch: number,
    ratio: Ratio,
    weight: number,
  ): Sample<string, Weighted> => ({
    test: testId,
    epoch,
    case: { weight },
    scorecard: { ratios: new Map([['recall', ratio]]) },
    metadata: {},
    outcome: 'answered',
    answer: 'an answer',
  });
  const log = new RunLog(info, [
    answered('a', 0, new Ratio(1, 1), 1),
    answered('a', 1, new Ratio(0, 3), 1),
    answered('b', 0, new Ratio(1, 1), 3),
    {
      test: 'c',
      epoch: 0,
      case: { weight: 1 },
      // A failed call scores as a missing answer (ADR 0005): none of 1.
      scorecard: { ratios: new Map([['recall', new Ratio(0, 1)]]) },
      metadata: {},
      outcome: 'failed',
      answer: null,
      error: 'timeout',
    },
  ]);
  const draws = [0, 1, 2];
  const bootstrap = new Bootstrap({
    nResamples: 1,
    randomIndex: () => draws.shift() ?? Number.NaN,
    interval: new PercentileInterval({ low: 0, high: 1, method: new Linear() }),
  });

  const interval = bootstrap.interval(log.experiment(), 'recall');

  // a is the mean of its two epochs, Ratio(0.5, 2), b counts 3 times,
  // Ratio(3, 3), and the failed c is Ratio(0, 1): 3.5 / 6. As four tests of
  // weight 1 it would be 2 / 6; without c, 3.5 / 5.
  assert.deepEqual(
    { low: interval?.low, high: interval?.high },
    { low: 3.5 / 6, high: 3.5 / 6 },
  );
});

test('a run log keeps its facts and each sample as given, with its parts of either variant, a replay with the usage of its first call, in order, from an iterable that it reads once', () => {
  const samples: (Sample<
    string,
    { readonly expected: string; readonly weight: number }
  > &
    Calls<Call>)[] = [
    {
      test: 'a',
      epoch: 0,
      case: { expected: 'five credits', weight: 1 },
      scorecard: { ratios: new Map([['recall', new Ratio(1, 1)]]) },
      metadata: { labels: 4, split: 'tuning' },
      call: { replayed: false, latencyMs: 6403 },
      calls: [
        {
          replayed: false,
          latencyMs: 6403,
          requestModel: 'claude-haiku-5-5',
          responseModel: undefined,
          usage: { input: 5567, output: 5309, cachedInput: 4021, cost: 0.002 },
        },
      ],
      outcome: 'answered',
      answer: 'five credits',
    },
    {
      test: 'b',
      epoch: 0,
      case: { expected: 'none', weight: 2 },
      scorecard: { ratios: new Map([['recall', new Ratio(0, 0)]]) },
      metadata: { labels: 3, split: 'tuning' },
      // A replay keeps the usage of the call that first gave its answer.
      call: { replayed: true },
      calls: [
        {
          replayed: true,
          requestModel: 'claude-haiku-5-5',
          responseModel: 'claude-haiku-5-5-20261101',
          usage: { input: 4021, output: 312, cachedInput: 0, cost: 0.001 },
        },
      ],
      outcome: 'answered',
      answer: 'none',
    },
  ];
  // A generator can be read only once.
  function* once() {
    yield* samples;
  }

  const log = new RunLog(info, once());

  assert.deepEqual(
    { info: log.info, samples: log.samples, again: log.samples },
    { info, samples, again: samples },
  );
});

test('epochs of one test with other weights are a RangeError when the log is built', () => {
  const epoch = (index: number, weight: number): Sample<string, Weighted> => ({
    test: 'a',
    epoch: index,
    case: { weight },
    scorecard: { ratios: new Map([['recall', new Ratio(1, 1)]]) },
    metadata: {},
    outcome: 'answered',
    answer: 'an answer',
  });

  assert.throws(() => new RunLog(info, [epoch(0, 1), epoch(1, 2)]), {
    name: 'RangeError',
    message: 'Test "a" has the weight 1, not 2: the weight belongs to the case',
  });
});

test('the experiment of a log weighs each test by the weight of its case', () => {
  const log = new RunLog(info, [
    {
      test: 'a',
      epoch: 0,
      case: { expected: 'five credits', weight: 3 },
      scorecard: { ratios: new Map([['recall', new Ratio(1, 1)]]) },
      metadata: {},
      outcome: 'answered',
      answer: 'five credits',
    },
    {
      test: 'b',
      epoch: 0,
      case: { expected: 'none', weight: 1 },
      scorecard: { ratios: new Map([['recall', new Ratio(0, 1)]]) },
      metadata: {},
      outcome: 'answered',
      answer: 'two credits',
    },
  ]);

  // a counts 3 times, Ratio(3, 3), and b once, Ratio(0, 1): 3 / 4. With the
  // weight 1 for each test it would be 1 / 2.
  const { ratio } = log.experiment().total('recall');

  assert.deepEqual(
    { part: ratio.part, whole: ratio.whole },
    { part: 3, whole: 4 },
  );
});

test('two samples of one test and epoch are a RangeError that names them', () => {
  const sample: Sample<string, Weighted> = {
    test: 'a',
    epoch: 0,
    case: { weight: 1 },
    scorecard: { ratios: new Map([['recall', new Ratio(1, 1)]]) },
    metadata: {},
    outcome: 'answered',
    answer: 'an answer',
  };

  assert.throws(() => new RunLog(info, [sample, { ...sample }]), {
    name: 'RangeError',
    message:
      'A run log has one sample for each test and epoch. Twice: a (epoch 0)',
  });
});

test('a run pair refuses two logs whose tests differ, and names each test that one log does not have', () => {
  const log = (tests: readonly string[]) =>
    new RunLog(
      info,
      tests.map((testId): Sample<string, Weighted> => ({
        test: testId,
        epoch: 0,
        case: { weight: 1 },
        scorecard: { ratios: new Map([['recall', new Ratio(1, 1)]]) },
        metadata: {},
        outcome: 'answered',
        answer: 'an answer',
      })),
    );

  assert.throws(() => new RunPair(log(['a', 'b']), log(['b', 'c'])), {
    name: 'RangeError',
    message:
      'A run pair needs the same test ids in the baseline and the change. Not in both: a, c',
  });
});

test('a run pair refuses a test whose weight is not the same in the two logs', () => {
  const log = (weight: number) =>
    new RunLog(info, [
      {
        test: 'a',
        epoch: 0,
        case: { weight },
        scorecard: { ratios: new Map([['recall', new Ratio(1, 1)]]) },
        metadata: {},
        outcome: 'failed',
        answer: null,
        error: 'timeout',
      },
    ]);

  assert.throws(() => new RunPair(log(1), log(2)), {
    name: 'RangeError',
    message:
      'A test has the same weight in the baseline and the change. Other weights: a (1 and 2)',
  });
});

test('a run pair keeps its baseline and its change, in that order', () => {
  const log = (label: string) =>
    new RunLog({ ...info, label }, [
      {
        test: 'a',
        epoch: 0,
        case: { weight: 1 },
        scorecard: { ratios: new Map([['recall', new Ratio(1, 1)]]) },
        metadata: {},
        outcome: 'answered',
        answer: 'an answer',
      },
    ]);
  const baseline = log('claude-haiku-5-5');
  const change = log('deepseek-v4.1-flash');

  const pair = new RunPair(baseline, change);

  assert.equal(pair.baseline, baseline);
  assert.equal(pair.change, change);
});

test('a run log keeps the parts of its run in its info: a build of this run with its time, or a reused build with none', () => {
  const built = new RunLog(
    { ...info, build: { replayed: false, latencyMs: 160_000 } },
    [],
  );
  const reused = new RunLog({ ...info, build: { replayed: true } }, []);

  assert.deepEqual(
    [built.info, reused.info],
    [
      { ...info, build: { replayed: false, latencyMs: 160_000 } },
      { ...info, build: { replayed: true } },
    ],
  );
});

test('a run pair keeps the parts of the run of each of its logs', () => {
  const log = (label: string, build: Call) =>
    new RunLog({ ...info, label, build }, [
      {
        test: 'a',
        epoch: 0,
        case: { weight: 1 },
        scorecard: { ratios: new Map([['recall', new Ratio(1, 1)]]) },
        metadata: {},
        outcome: 'answered',
        answer: 'an answer',
      },
    ]);

  const pair = new RunPair(
    log('bge-small', { replayed: false, latencyMs: 160_000 }),
    log('embeddinggemma-2', { replayed: true }),
  );

  // The type checker reads the build of each log of the pair; without the
  // Info of the logs, these two lines do not compile.
  const baselineBuild: Call = pair.baseline.info.build;
  const changeBuild: Call = pair.change.info.build;
  assert.deepEqual(
    [baselineBuild, changeBuild],
    [{ replayed: false, latencyMs: 160_000 }, { replayed: true }],
  );
});

test('the types refuse a log whose reused build holds a time, also when replayed is a boolean', () => {
  const fromBoolean = (cached: boolean, latencyMs: number) =>
    new RunLog<string, Weighted, unknown, { readonly build: Call }>(
      // @ts-expect-error A reused build has no time of its own.
      { ...info, build: { replayed: cached, latencyMs } },
      [],
    );

  // The log that the types refuse still builds at run time; the claim of this
  // test is the error that the type checker must give.
  assert.equal(typeof fromBoolean, 'function');
});

test('the types refuse a failed sample with an answer or with no error, and an answered sample with no answer', () => {
  const facts = {
    test: 'a',
    epoch: 0,
    case: { weight: 1 },
    scorecard: { ratios: new Map([['recall', new Ratio(1, 1)]]) },
    metadata: {},
  } as const;
  // @ts-expect-error A failed call has no answer: its answer is null.
  const failed: Sample<string, Weighted> = {
    ...facts,
    outcome: 'failed',
    answer: 'an answer',
    error: 'timeout',
  };
  // @ts-expect-error A failed sample holds its error.
  const silent: Sample<string, Weighted> = {
    ...facts,
    outcome: 'failed',
    answer: null,
  };
  // @ts-expect-error An answered sample holds its answer.
  const answered: Sample<string, Weighted> = { ...facts, outcome: 'answered' };

  // The values that the types refuse still build at run time; the claims of
  // this test are the three errors that the type checker must give.
  assert.equal([failed, silent, answered].length, 3);
});

test('the types refuse a replay with a latency, also when replayed is a boolean, a model call that names no model, and a new call with no latency', () => {
  const fromBoolean = (cached: boolean, latencyMs: number) => {
    // @ts-expect-error A replay has no latency, so a call that may be a replay holds none.
    const call: Call = { replayed: cached, latencyMs };
    return call;
  };
  // @ts-expect-error A model call names the model that it asked for.
  const unnamed: ModelCall = {
    replayed: false,
    latencyMs: 1000,
    responseModel: undefined,
    usage: undefined,
  };
  // @ts-expect-error A new call took its latency.
  const unmeasured: Call = { replayed: false };

  // The values that the types refuse still build at run time; the claims of
  // this test are the three errors that the type checker must give.
  assert.equal([fromBoolean(true, 5), unnamed, unmeasured].length, 3);
});
