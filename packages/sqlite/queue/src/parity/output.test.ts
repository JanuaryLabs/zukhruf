import assert from 'node:assert/strict';
import { describe } from 'node:test';

import { it } from '@zukhruf/parameterized-test';

import { flush } from '../testing/flush.ts';
import { id } from '../testing/job-id.ts';
import { poll } from '../testing/poll.ts';
import * as Parity from './parity.ts';

// An output with each serialized error's stack replaced by whether it was
// there, since stacks differ by backend and line.
function withoutStacks(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(withoutStacks);
  }
  const isError = 'name' in value && 'message' in value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) =>
      isError && key === 'stack'
        ? ['hasStack', typeof item === 'string']
        : [key, withoutStacks(item)],
    ),
  );
}

// The fields a driver error shares across drivers; the rest (file, line,
// routine, ...) are Postgres's own diagnostics.
function driverError(error: unknown) {
  if (error === null || typeof error !== 'object') {
    return error;
  }
  return {
    name: 'name' in error ? error.name : undefined,
    message: 'message' in error ? error.message : undefined,
    code: 'code' in error ? error.code : undefined,
  };
}

const invalidJson = {
  name: 'error',
  message: 'invalid input syntax for type json',
  code: '22P02',
};
const unsupportedEscape = {
  name: 'error',
  message: 'unsupported Unicode escape sequence',
  code: '22P05',
};

describe('outputs', () => {
  it('store what a one-job handler returns or throws, as pg-boss serializes it', async () => {
    const returns: Record<string, () => unknown> = {
      object: () => ({ a: 1 }),
      array: () => [1, 2],
      text: () => 'text',
      number: () => 7,
      nothing: () => undefined,
      empty: () => null,
      callback: () => () => 1,
      nestedError: () => ({ cause: new Error('inner') }),
      jsonText: () => ({ toJSON: () => '{"a":1}' }),
      jsonNothing: () => ({ toJSON: () => undefined }),
      returnedError: () => new Error('returned'),
      thrown: () => {
        throw new Error('boom');
      },
      // A handler may throw any value; pg-boss stores a string or a plain
      // object as the failure output.
      thrownText: () => {
        const text: unknown = 'boom';
        throw text;
      },
      thrownObject: () => {
        const object: unknown = { code: 1 };
        throw object;
      },
      thrownWithCause: () => {
        throw new Error('outer', { cause: new Error('inner') });
      },
    };
    const observed = await Parity.assertSame(async ({ queue, clock }) => {
      await queue.start();
      for (const [n, [name, value]] of Object.entries(returns).entries()) {
        await queue.createQueue(name, { retryLimit: 0 });
        await queue.send(name, null, { id: id(n + 1) });
        await queue.work(name, {}, async () => value());
      }
      await queue.createQueue('batch');
      await queue.send('batch', null, { id: id(20) });
      await queue.send('batch', null, { id: id(21) });
      await queue.work('batch', { batchSize: 2 }, async () => ({ a: 1 }));
      await queue.createQueue('batchThrown', { retryLimit: 0 });
      await queue.send('batchThrown', null, { id: id(22) });
      await queue.send('batchThrown', null, { id: id(23) });
      await queue.work('batchThrown', { batchSize: 2 }, async () => {
        throw new Error('batch');
      });
      await flush(clock);
      const outputs: Record<string, unknown> = {};
      for (const name of [...Object.keys(returns), 'batch', 'batchThrown']) {
        const jobs = await queue.findJobs(name);
        outputs[name] = jobs.map((job) => ({
          state: job.state,
          output: withoutStacks(job.output),
        }));
      }
      return outputs;
    });

    // complete() stores the result only for a one-job batch (manager.js:725),
    // through mapCompletionDataArg: null, undefined and functions as null,
    // objects as they are, anything else as { value }, all through
    // serialize-error (manager.js:2202-2210); a throw fails the job with the
    // serialized error (manager.js:736-753).
    const completed = (output: unknown) => [{ state: 'completed', output }];
    const failed = (output: unknown) => ({ state: 'failed', output });
    assert.deepStrictEqual(observed, {
      object: completed({ a: 1 }),
      array: completed({ value: [1, 2] }),
      text: completed({ value: 'text' }),
      number: completed({ value: 7 }),
      nothing: completed(null),
      empty: completed(null),
      callback: completed(null),
      nestedError: completed({
        cause: { name: 'Error', message: 'inner', hasStack: true },
      }),
      jsonText: completed({ a: 1 }),
      jsonNothing: completed(null),
      returnedError: completed({
        name: 'Error',
        message: 'returned',
        hasStack: true,
      }),
      thrown: [failed({ name: 'Error', message: 'boom', hasStack: true })],
      thrownText: [failed({ value: 'boom' })],
      thrownObject: [failed({ code: 1 })],
      thrownWithCause: [
        failed({
          name: 'Error',
          message: 'outer',
          hasStack: true,
          cause: { name: 'Error', message: 'inner', hasStack: true },
        }),
      ],
      batch: [
        { state: 'completed', output: null },
        { state: 'completed', output: null },
      ],
      batchThrown: [
        failed({ name: 'Error', message: 'batch', hasStack: true }),
        failed({ name: 'Error', message: 'batch', hasStack: true }),
      ],
    });
  });

  it('store what fail() is given, and reject what jsonb cannot store', async () => {
    const observed = await Parity.assertSame(async ({ queue, clock }) => {
      await queue.start();
      await queue.createQueue('given', { retryLimit: 0 });
      await queue.send('given', null, { id: id(1) });
      await queue.fail('given', id(1), { a: 1 });
      const rejected: Record<string, unknown> = {};
      const inputs: Record<string, object> = {
        date: new Date(0),
        nul: { text: 'a\u0000b' },
        nulKey: { 'a\u0000b': 1 },
        lone: { text: 'a\ud800' },
        loneKey: { 'k\udc00': 1 },
        bigint: { n: 1n },
      };
      for (const [n, [name, data]] of Object.entries(inputs).entries()) {
        await queue.createQueue(name, { retryLimit: 0 });
        await queue.send(name, null, { id: id(n + 2) });
        const error = await queue.fail(name, id(n + 2), data).then(
          () => null,
          (thrown: unknown) => thrown,
        );
        const [job] = await queue.findJobs(name);
        rejected[name] = { error: driverError(error), state: job?.state };
      }
      await queue.createQueue('returnsDate', { retryLimit: 0 });
      await queue.send('returnsDate', null, { id: id(9) });
      await queue.work('returnsDate', {}, async () => new Date(0));
      await flush(clock);
      const [given] = await queue.findJobs('given');
      const [returnsDate] = await queue.findJobs('returnsDate');
      return {
        given: { state: given?.state, output: given?.output },
        rejected,
        returnsDate: {
          state: returnsDate?.state,
          output: driverError(returnsDate?.output),
        },
      };
    });

    // Both drivers bind a string as JSON text: a Date serializes to its ISO
    // string, which jsonb rejects (22P02), as it rejects \u0000 (22P05) and an
    // unpaired surrogate (22P02); serialize-error turns a bigint into "1n"
    // before the driver sees it (manager.js:2202-2210). A
    // rejected fail() changes nothing; a rejected completion fails the job
    // with the driver's error (manager.js:725, 736-753).
    assert.deepStrictEqual(observed, {
      given: { state: 'failed', output: { a: 1 } },
      rejected: {
        date: { error: invalidJson, state: 'created' },
        nul: { error: unsupportedEscape, state: 'created' },
        nulKey: { error: unsupportedEscape, state: 'created' },
        lone: { error: invalidJson, state: 'created' },
        loneKey: { error: invalidJson, state: 'created' },
        bigint: { error: null, state: 'failed' },
      },
      returnsDate: { state: 'failed', output: invalidJson },
    });
  });

  // The refused completion throws, and the fail that follows stores the
  // driver's error, which does not hold the output (manager.js:725, 736-753).
  void it.each(
    [
      {
        name: '\\u0000 in a value',
        value: { text: 'a\u0000b' },
        refusal: unsupportedEscape,
      },
      {
        name: '\\u0000 in a key',
        value: { 'a\u0000b': 1 },
        refusal: unsupportedEscape,
      },
      {
        name: 'a lone surrogate',
        value: { text: 'a\ud800' },
        refusal: invalidJson,
      },
    ],
    ({ name, value, refusal }) =>
      it(`retries a job whose handler returned ${name}, with the refusal as its output and no error event`, async () => {
        const observed = await Parity.assertSame(
          async ({ queue, clock, errors }) => {
            await queue.start();
            await queue.createQueue('jobs', { retryLimit: 1 });
            await queue.send('jobs', null, { id: id(1) });
            let calls = 0;
            await queue.work('jobs', async () => {
              calls += 1;
              return value;
            });
            const seen = async () => {
              const [job] = await queue.findJobs('jobs');
              return { state: job?.state, output: driverError(job?.output) };
            };
            await flush(clock);
            const first = await seen();
            await poll(clock);
            return { first, last: await seen(), calls, errors: errors.length };
          },
        );

        assert.deepStrictEqual(observed, {
          first: { state: 'retry', output: refusal },
          last: { state: 'failed', output: refusal },
          calls: 2,
          errors: 0,
        });
      }),
  );

  // Here the fail itself is refused: the thrown error holds the escape.
  it('leaves a job active, with an error event, when its handler throws an error that jsonb cannot store', async () => {
    const observed = await Parity.assertSame(
      async ({ queue, clock, errors }) => {
        await queue.start();
        await queue.createQueue('jobs', { retryLimit: 1 });
        await queue.send('jobs', null, { id: id(1) });
        await queue.work('jobs', async () => {
          throw new Error('a\u0000b');
        });
        await flush(clock);
        const [job] = await queue.findJobs('jobs');
        return {
          state: job?.state,
          output: job?.output,
          errors: errors.map((error) => ({
            code: 'code' in error ? error.code : undefined,
            message: error.message.replace(/Worker: .*\)/, 'Worker: <worker>)'),
          })),
        };
      },
    );

    assert.deepStrictEqual(observed, {
      state: 'active',
      output: null,
      errors: [
        {
          code: '22P05',
          message:
            'unsupported Unicode escape sequence (Queue: jobs, Worker: <worker>)',
        },
      ],
    });
  });
});
