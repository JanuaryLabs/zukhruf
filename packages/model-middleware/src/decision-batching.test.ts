import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { Experimental_DecisionModelV4 as DecisionModel } from '@ai-sdk/provider';
import {
  type Experimental_DecisionModel,
  type Experimental_DecisionQuestion,
  Experimental_DecisionRefusalError,
  experimental_decide,
} from 'ai';
import { Experimental_DecisionMockModelV4 } from 'ai/test';

import { untilAborted } from '@zukhruf/async';
import { TestClock } from '@zukhruf/testing/clock';

import { decisionBatchingMiddleware, wrapDecisionModel } from './index.ts';

// A decision model wrapped with a batching middleware of its own.
const batch = (model: DecisionModel) =>
  wrapDecisionModel({ model, middleware: decisionBatchingMiddleware() });

// A signal that no test aborts.
const running = new AbortController().signal;

// One call that reached the inner model.
type Call = {
  readonly texts: readonly string[];
  readonly questions: Readonly<Record<string, Experimental_DecisionQuestion>>;
  readonly abortSignal: AbortSignal | undefined;
  readonly maxOutputTokens: number | undefined;
};

// No decision model can run in a test. This stand-in is the mock decision
// model of ai/test, under the real experimental_decide. It answers
// each boolean question of a call from the probability that the test gives
// for the instructions and the text, so a question under a wrong id, or about
// another text, fails. It records each call. A test can hold a call, or fail
// it, with `answer`, which gets the signal of the call.
function model(
  probabilities: ReadonlyMap<string, ReadonlyMap<string, number | 'refusal'>>,
  calls: Call[],
  answer: (
    abortSignal: AbortSignal | undefined,
  ) => Promise<void> = async () => {},
): DecisionModel {
  return new Experimental_DecisionMockModelV4({
    provider: 'test',
    modelId: 'decision-stand-in',
    supportedQuestionTypes: ['boolean'],
    doDecide: async ({ state, questions, abortSignal, maxOutputTokens }) => {
      const texts = state.map((part) =>
        part.type === 'text' ? part.text : JSON.stringify(part),
      );
      calls.push({ texts, questions, abortSignal, maxOutputTokens });
      const [text = ''] = texts;
      const answers = Object.fromEntries(
        Object.entries(questions).map(([id, question]) => {
          const instructions =
            typeof question.instructions === 'string'
              ? question.instructions
              : JSON.stringify(question.instructions);
          const probability = probabilities.get(instructions)?.get(text);
          if (probability === undefined)
            throw new Error(`The test has no answer for ${id} about ${text}.`);
          return [
            id,
            probability === 'refusal'
              ? { type: 'refusal' as const }
              : { type: 'boolean' as const, probability },
          ];
        }),
      );
      await answer(abortSignal);
      return {
        answers,
        usage: { inputTokens: 40, outputTokens: 2 },
        warnings: [],
      };
    },
  });
}

// The texts of the articles of one stream.
const STREAM = [
  'Nvidia shows its next AI accelerator',
  'Phishing kits copy bank logins',
  'TSMC makes 2 nm chips in Arizona',
  'Cloud company beats its forecast',
];

const CHIPS =
  'New computer chips and AI hardware, and how chips are made and supplied.';
const SECURITY =
  'Cybersecurity: attacks, breaches, vulnerabilities and the tools that defend against them.';
const question = (description: string) =>
  `Is the main subject of this article: ${description}?`;

const PROBABILITIES = new Map([
  [
    question(CHIPS),
    new Map([
      ['Nvidia shows its next AI accelerator', 0.9],
      ['Phishing kits copy bank logins', 0.05],
      ['TSMC makes 2 nm chips in Arizona', 0.92],
      ['Cloud company beats its forecast', 0.1],
    ]),
  ],
  [
    question(SECURITY),
    new Map([
      ['Nvidia shows its next AI accelerator', 0.2],
      ['Phishing kits copy bank logins', 0.95],
      ['TSMC makes 2 nm chips in Arizona', 0.2],
      ['Cloud company beats its forecast', 0.3],
    ]),
  ],
]);

// The probability of each article of the stream for each interest. All the
// calls start together, as the scorers of several interests score one stream
// together with Promise.all.
function score(
  decisionModel: Experimental_DecisionModel,
  descriptions: readonly string[],
): Promise<number[][]> {
  return Promise.all(
    descriptions.map((description) =>
      Promise.all(
        STREAM.map(async (text) => {
          const { answers } = await experimental_decide({
            model: decisionModel,
            abortSignal: running,
            state: text,
            questions: {
              relevant: {
                type: 'boolean',
                instructions: question(description),
              },
            },
          });
          return answers.relevant.probability;
        }),
      ),
    ),
  );
}

// Two experimental_decide calls with one boolean question each, about one
// text, started together.
function ask(
  decisionModel: Experimental_DecisionModel,
  signals: readonly [AbortSignal, AbortSignal],
) {
  return signals.map((abortSignal, n) =>
    experimental_decide({
      model: decisionModel,
      abortSignal,
      state: 'Nvidia shows its next AI accelerator',
      questions: {
        relevant: {
          type: 'boolean',
          instructions: question(n === 0 ? CHIPS : SECURITY),
        },
      },
    }),
  );
}

describe('decisionBatchingMiddleware', () => {
  test('two interests that ask about one stream together ask the inner model once for each article, with both questions, and each gets the answers it gets without the decorator', async () => {
    const direct: Call[] = [];
    const expected = await score(model(PROBABILITIES, direct), [
      CHIPS,
      SECURITY,
    ]);
    const calls: Call[] = [];
    const batching = batch(model(PROBABILITIES, calls));

    const probabilities = await score(batching, [CHIPS, SECURITY]);

    assert.deepEqual(probabilities, expected);
    assert.equal(direct.length, 8);
    assert.deepEqual(
      calls.map(({ texts, questions }) => [
        texts,
        Object.values(questions).map(({ instructions }) => instructions),
      ]),
      STREAM.map((text) => [[text], [question(CHIPS), question(SECURITY)]]),
    );
  });

  test('a lone interest gets the answers it gets without the decorator, and a lone call reaches the inner model unchanged, with its own signal', async () => {
    const expected = await score(model(PROBABILITIES, []), [CHIPS]);
    const calls: Call[] = [];
    const batching = batch(model(PROBABILITIES, calls));
    const own = new AbortController().signal;
    const questions = {
      relevant: { type: 'boolean' as const, instructions: question(CHIPS) },
    };

    const probabilities = await score(batching, [CHIPS]);
    await experimental_decide({
      model: batching,
      abortSignal: own,
      state: 'Nvidia shows its next AI accelerator',
      questions,
    });

    assert.deepEqual(probabilities, expected);
    assert.equal(calls.length, 5);
    assert.deepEqual(
      calls.slice(0, 4).map((call) => Object.keys(call.questions)),
      [['relevant'], ['relevant'], ['relevant'], ['relevant']],
    );
    assert.deepEqual(calls[4]?.questions, questions);
    assert.equal(calls[4].abortSignal, own);
  });

  test('two calls whose provider options list the same keys in another order ask the inner model once (#8207)', async () => {
    const calls: Call[] = [];
    const batching = batch(model(PROBABILITIES, calls));

    await Promise.all(
      [
        { test: { temperature: 0, seed: 7 } },
        { test: { seed: 7, temperature: 0 } },
      ].map((providerOptions, n) =>
        experimental_decide({
          model: batching,
          abortSignal: running,
          state: 'Nvidia shows its next AI accelerator',
          providerOptions,
          questions: {
            relevant: {
              type: 'boolean',
              instructions: question(n === 0 ? CHIPS : SECURITY),
            },
          },
        }),
      ),
    );

    assert.equal(calls.length, 1);
  });

  test('calls that differ only in one option, or with a state that is not text, reach the inner model one by one, unchanged', async () => {
    const calls: Call[] = [];
    const probabilities = new Map([
      [
        question(CHIPS),
        new Map([
          ['Nvidia shows its next AI accelerator', 0.9],
          ['{"type":"json","value":{"title":"Nvidia"}}', 0.8],
        ]),
      ],
    ]);
    const batching = batch(model(probabilities, calls));
    const questions = {
      relevant: { type: 'boolean' as const, instructions: question(CHIPS) },
    };
    const text = 'Nvidia shows its next AI accelerator';
    // Each pair differs in one option only.
    const pairs = [
      [{ maxOutputTokens: 5 }, { maxOutputTokens: 6 }],
      [{ headers: { 'x-run': 'a' } }, { headers: { 'x-run': 'b' } }],
      [
        { providerOptions: { test: { slot: 1 } } },
        { providerOptions: { test: { slot: 2 } } },
      ],
      [{ reasoning: 'none' as const }, { reasoning: 'low' as const }],
    ];

    await Promise.all([
      ...pairs.flat().map((options) =>
        experimental_decide({
          model: batching,
          state: text,
          questions,
          ...options,
        }),
      ),
      ...[1, 2].map(() =>
        experimental_decide({
          model: batching,
          state: { title: 'Nvidia' },
          questions,
        }),
      ),
    ]);

    assert.equal(calls.length, 10);
    assert.deepEqual(
      calls.map((call) => call.questions),
      calls.map(() => questions),
    );
  });

  // Only the abort of a caller settles its call: the timeout fails a wrapper
  // that drops it.
  test('a caller that aborts before the window closes leaves the other caller alone: it reaches the inner model unchanged, with its own signal', async () => {
    const calls: Call[] = [];
    const batching = batch(model(PROBABILITIES, calls));
    const stop = new AbortController();
    const reason = new Error('The page is gone.');
    const own = new AbortController().signal;
    const decisions = ask(batching, [stop.signal, own]);
    // This macrotask runs before the window closes: the calls reached the
    // model in microtasks, and the window was scheduled after this one.
    setImmediate(() => stop.abort(reason));

    const [stopped, kept] = await Promise.allSettled(decisions);

    assert.deepEqual(stopped, { status: 'rejected', reason });
    assert.equal(kept?.status, 'fulfilled');
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]?.questions, {
      relevant: { type: 'boolean', instructions: question(SECURITY) },
    });
    assert.equal(calls[0].abortSignal, own);
  });

  // Only the abort of a caller settles its call: the timeout fails a wrapper
  // that drops it.
  test('when every caller aborts before the window closes, the inner model gets no call', async (t) => {
    await using clock = new TestClock(t, 0);
    const calls: Call[] = [];
    const batching = batch(model(PROBABILITIES, calls));
    const stop = new AbortController();
    const reason = new Error('The reader stops.');
    const decisions = ask(batching, [stop.signal, stop.signal]);
    setImmediate(() => stop.abort(reason));

    const settled = await Promise.allSettled(decisions);
    // The window closed in this turn or closes in the next one, and a merged
    // call would go out as it closes.
    await clock.tick(0);

    assert.deepEqual(settled, [
      { status: 'rejected', reason },
      { status: 'rejected', reason },
    ]);
    assert.deepEqual(calls, []);
  });

  test('a caller that aborts rejects at once with its reason, and the other caller of the merged call gets its answer from an inner call that is not aborted', async (t) => {
    await using clock = new TestClock(t, 0);
    const calls: Call[] = [];
    const stop = new AbortController();
    const reason = new Error('The page is gone.');
    const settled: string[] = [];
    // Holds the merged call until all that the stop sets off has run.
    const batching = batch(
      model(PROBABILITIES, calls, async () => {
        stop.abort(reason);
        await clock.tick(0);
        settled.push('the inner model answers');
      }),
    );

    const [stopped, kept] = await Promise.allSettled(
      ask(batching, [stop.signal, running]).map((decision, n) =>
        decision.finally(() => {
          settled.push(`caller ${n} settles`);
        }),
      ),
    );

    assert.deepEqual(stopped, { status: 'rejected', reason });
    assert.deepEqual(settled, [
      'caller 0 settles',
      'the inner model answers',
      'caller 1 settles',
    ]);
    assert.equal(
      kept?.status === 'fulfilled' && kept.value.answers.relevant.probability,
      0.2,
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.abortSignal?.aborted, false);
  });

  test('a merged call aborts only when its last live caller aborts', async () => {
    const calls: Call[] = [];
    const first = new AbortController();
    const second = new AbortController();
    const reason = new Error('The reader stops.');
    const seen: boolean[] = [];
    // Holds the merged call until its signal aborts. The second caller
    // aborts first, then the first caller.
    const batching = batch(
      model(PROBABILITIES, calls, (abortSignal) => {
        setTimeout(() => {
          second.abort(reason);
          seen.push(abortSignal?.aborted === true);
        }, 10);
        setTimeout(() => first.abort(reason), 20);
        return untilAborted(new Promise<never>(() => {}), abortSignal);
      }),
    );

    const settled = await Promise.allSettled(
      ask(batching, [first.signal, second.signal]),
    );

    assert.deepEqual(settled, [
      { status: 'rejected', reason },
      { status: 'rejected', reason },
    ]);
    assert.equal(calls.length, 1);
    assert.deepEqual(seen, [false]);
    assert.equal(calls[0]?.abortSignal?.aborted, true);
  });

  test('the usage of a merged call goes to its first caller only, so a sum over the callers is the usage of the inner model', async () => {
    const calls: Call[] = [];
    const batching = batch(model(PROBABILITIES, calls));

    const results = await Promise.all(ask(batching, [running, running]));

    assert.equal(calls.length, 1);
    assert.deepEqual(
      results.map(({ usage }) => usage),
      [
        { inputTokens: 40, outputTokens: 2, totalTokens: 42 },
        {
          inputTokens: undefined,
          outputTokens: undefined,
          totalTokens: undefined,
        },
      ],
    );
  });

  // A caller that the error does not reach would wait for ever: the timeout
  // fails it fast.
  test('an inner model that fails rejects every caller of the merged call with its error', async () => {
    const failure = new Error('The decision server is down.');
    const calls: Call[] = [];
    const batching = batch(
      model(PROBABILITIES, calls, async () => {
        throw failure;
      }),
    );

    const settled = await Promise.allSettled(ask(batching, [running, running]));

    assert.equal(calls.length, 1);
    assert.deepEqual(settled, [
      { status: 'rejected', reason: failure },
      { status: 'rejected', reason: failure },
    ]);
  });

  test("a refusal of one interest's question fails only that call, with the refusal error of the AI SDK", async () => {
    const calls: Call[] = [];
    const probabilities = new Map<
      string,
      ReadonlyMap<string, number | 'refusal'>
    >([
      ...PROBABILITIES,
      [
        question(SECURITY),
        new Map<string, number | 'refusal'>([
          ['Nvidia shows its next AI accelerator', 0.2],
          ['Phishing kits copy bank logins', 'refusal'],
          ['TSMC makes 2 nm chips in Arizona', 0.2],
          ['Cloud company beats its forecast', 0.3],
        ]),
      ],
    ]);
    const batching = batch(model(probabilities, calls));
    const [expected] = await score(model(PROBABILITIES, []), [CHIPS]);

    const [chips, security] = await Promise.allSettled([
      score(batching, [CHIPS]),
      score(batching, [SECURITY]),
    ]);

    assert.equal(security.status, 'rejected');
    assert.ok(security.reason instanceof Experimental_DecisionRefusalError);
    assert.deepEqual(chips.status === 'fulfilled' && chips.value, [expected]);
    assert.equal(calls.length, 4);
  });

  test('one middleware over two models never merges a call to one model with a call to the other', async () => {
    const middleware = decisionBatchingMiddleware();
    const chips: Call[] = [];
    const security: Call[] = [];
    const decide = async (calls: Call[], description: string) => {
      const { answers } = await experimental_decide({
        model: wrapDecisionModel({
          model: model(PROBABILITIES, calls),
          middleware,
        }),
        abortSignal: running,
        state: 'Nvidia shows its next AI accelerator',
        questions: {
          relevant: { type: 'boolean', instructions: question(description) },
        },
      });
      return answers.relevant.probability;
    };

    const probabilities = await Promise.all([
      decide(chips, CHIPS),
      decide(security, SECURITY),
    ]);

    assert.deepEqual(probabilities, [0.9, 0.2]);
    assert.deepEqual(
      [chips, security].map((calls) =>
        calls.map(({ questions }) => Object.keys(questions)),
      ),
      [[['relevant']], [['relevant']]],
    );
  });

  test('two texts of one window go to the inner model as two merged calls, and the callers of the fast one settle before the slow one answers', async (t) => {
    await using clock = new TestClock(t, 0);
    const settled: string[] = [];
    const slow = 'TSMC makes 2 nm chips in Arizona';
    const fast = 'Nvidia shows its next AI accelerator';
    const calls: Call[] = [];
    const batching = batch(
      model(PROBABILITIES, calls, async () => {
        if (calls.length > 1) return;
        // Holds the slow call until all that the fast one sets off has run.
        await clock.tick(0);
        settled.push('the inner model answers about the slow text');
      }),
    );
    const decide = (text: string, description: string) =>
      experimental_decide({
        model: batching,
        abortSignal: running,
        state: text,
        questions: {
          relevant: { type: 'boolean', instructions: question(description) },
        },
      }).then(({ answers }) => {
        settled.push(`a caller about ${text} settles`);
        return answers.relevant.probability;
      });

    const probabilities = await Promise.all([
      decide(slow, CHIPS),
      decide(slow, SECURITY),
      decide(fast, CHIPS),
      decide(fast, SECURITY),
    ]);

    assert.deepEqual(probabilities, [0.92, 0.2, 0.9, 0.2]);
    assert.deepEqual(
      calls.map(({ texts, questions }) => [texts, Object.keys(questions)]),
      [
        [[slow], ['0.relevant', '1.relevant']],
        [[fast], ['0.relevant', '1.relevant']],
      ],
    );
    assert.deepEqual(settled, [
      `a caller about ${fast} settles`,
      `a caller about ${fast} settles`,
      'the inner model answers about the slow text',
      `a caller about ${slow} settles`,
      `a caller about ${slow} settles`,
    ]);
  });

  // A caller that the failure does not reach would wait for ever: the timeout
  // fails it fast.
  test('an inner model that fails with a value that is not an Error rejects each caller of the merged call, and a lone caller, with that value', async () => {
    const failure = { code: 'DOWN', message: 'The decision server is down.' };
    const calls: Call[] = [];
    const batching = batch(
      model(PROBABILITIES, calls, () => {
        // A provider can reject with any value.
        const down = Promise.withResolvers<undefined>();
        down.reject(failure);
        return down.promise;
      }),
    );

    const merged = await Promise.allSettled(ask(batching, [running, running]));
    const lone = await Promise.allSettled([
      experimental_decide({
        model: batching,
        abortSignal: running,
        state: 'Nvidia shows its next AI accelerator',
        questions: {
          relevant: { type: 'boolean', instructions: question(CHIPS) },
        },
      }),
    ]);

    assert.equal(calls.length, 2);
    assert.deepEqual(merged, [
      { status: 'rejected', reason: failure },
      { status: 'rejected', reason: failure },
    ]);
    assert.deepEqual(lone, [{ status: 'rejected', reason: failure }]);
  });

  test('a merged call that answered no longer follows its callers: when they all abort later, its signal stays live', async () => {
    const calls: Call[] = [];
    const batching = batch(model(PROBABILITIES, calls));
    const first = new AbortController();
    const second = new AbortController();

    await Promise.all(ask(batching, [first.signal, second.signal]));
    first.abort(new Error('The reader stops.'));
    second.abort(new Error('The reader stops.'));

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.abortSignal?.aborted, false);
  });
});
