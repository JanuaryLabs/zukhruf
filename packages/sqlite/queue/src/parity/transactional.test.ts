import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { Job, WorkOptions } from 'pg-boss';

import { callUntyped } from '../testing/call-untyped.ts';
import { flush } from '../testing/flush.ts';
import { holding } from '../testing/holding.ts';
import { id } from '../testing/job-id.ts';
import { jobStates } from '../testing/job-states.ts';
import { poll } from '../testing/poll.ts';
import * as Parity from './parity.ts';

// What a call did: 'resolved', or what it rejected with. An AssertionError
// keeps the fields node:assert derives from how it was raised, so a refusal
// thrown another way than pg-boss's assert(value, message) differs.
async function outcome(call: () => Promise<unknown>) {
  try {
    await call();
    return 'resolved';
  } catch (error) {
    if (error instanceof assert.AssertionError) {
      const { name, message, code, actual, expected, operator } = error;
      return {
        name,
        message,
        code,
        actual,
        expected,
        operator,
        generatedMessage: error.generatedMessage,
      };
    }
    return Error.isError(error)
      ? `${error.name}: ${error.message}`
      : String(error);
  }
}

// node_modules/pg-boss/dist/manager.js:1185-1186, raised for the harness's
// fromPglite adapter, which implements no beginTransaction
// (adapters/pglite.js:16-155), and by SQLite for every transactional worker.
const refused = {
  name: 'AssertionError',
  message:
    'transactional workers require a database connection pg-boss can open a transaction on: the built-in pool, or a db adapter implementing beginTransaction',
  code: 'ERR_ASSERTION',
  actual: false,
  expected: true,
  operator: '==',
  generatedMessage: false,
};

describe('transactional workers', () => {
  it('are refused after the argument and stopped checks, registering nothing, while transactional: false runs', async () => {
    const observed = await Parity.assertSame(async ({ queue, clock }) => {
      const refusedRan: string[] = [];
      const refusedHandler = async (jobs: Job<unknown>[]) => {
        refusedRan.push(...jobs.map((job) => job.id));
      };
      const beforeStart = await outcome(() =>
        queue.work('jobs', { transactional: true }, refusedHandler),
      );
      await queue.start();
      await queue.createQueue('jobs');
      const cases: Record<string, WorkOptions> = {
        plain: { transactional: true },
        timeout: { transactional: true, transactionTimeoutSeconds: 5 },
        noTimeout: { transactional: true, transactionTimeoutSeconds: 0 },
        negativeTimeout: { transactional: true, transactionTimeoutSeconds: -1 },
        pollingTooFast: { transactional: true, pollingIntervalSeconds: 0.4 },
        localGroupOverLocal: {
          transactional: true,
          localGroupConcurrency: 3,
          localConcurrency: 2,
        },
        perJobResults: { transactional: true, perJobResults: true },
      };
      const started: Record<string, unknown> = {};
      for (const [label, options] of Object.entries(cases)) {
        started[label] = await outcome(() =>
          queue.work('jobs', options, refusedHandler),
        );
      }

      await queue.send('jobs', null, { id: id(1) });
      await poll(clock);
      const afterRefusals = {
        refusedRan: [...refusedRan],
        states: await jobStates(queue, 'jobs'),
      };

      const argumentCounts: number[] = [];
      await queue.work(
        'jobs',
        { transactional: false },
        async (...args: unknown[]) => {
          argumentCounts.push(args.length);
        },
      );
      await flush(clock);
      const nonTransactional = {
        argumentCounts,
        states: await jobStates(queue, 'jobs'),
      };

      await queue.stop({ graceful: false, close: false });
      const whenStopped = await outcome(() =>
        queue.work('jobs', { transactional: true }, refusedHandler),
      );
      return {
        beforeStart,
        started,
        afterRefusals,
        nonTransactional,
        whenStopped,
        refusedRan,
      };
    });

    // work() runs checkWorkArgs (attorney.js:358-401), then the stopped check
    // (manager.js:1178-1180), then the capability assert (919-920), before it
    // stores a local group limit or spawns a worker (1200-1332). The bound is
    // only validated (attorney.js:390-401). Without transactional the handler
    // gets the jobs alone (manager.js:698-700).
    const checkWorkArgs = (message: string) => ({ ...refused, message });
    assert.deepStrictEqual(observed, {
      beforeStart: refused,
      started: {
        plain: refused,
        timeout: refused,
        noTimeout: refused,
        negativeTimeout: checkWorkArgs(
          'transactionTimeoutSeconds must be an integer from 0 to 2147483',
        ),
        pollingTooFast: checkWorkArgs(
          'configuration assert: pollingIntervalSeconds must be at least every 500ms',
        ),
        localGroupOverLocal: checkWorkArgs(
          'localGroupConcurrency (3) cannot exceed localConcurrency (2)',
        ),
        perJobResults: checkWorkArgs(
          'transactional cannot be combined with perJobResults',
        ),
      },
      afterRefusals: {
        refusedRan: [],
        states: [{ id: id(1), state: 'created' }],
      },
      nonTransactional: {
        argumentCounts: [1],
        states: [{ id: id(1), state: 'completed' }],
      },
      whenStopped: 'Error: Workers are disabled. pg-boss is stopped',
      refusedRan: [],
    });
  });

  it("leave an earlier worker's local group limit as it was", async () => {
    const observed = await Parity.assertSame(async ({ queue, clock }) => {
      await queue.start();
      await queue.createQueue('jobs');
      const held = holding((job) => job.id);
      await queue.work(
        'jobs',
        { localConcurrency: 2, localGroupConcurrency: 2 },
        held.handler,
      );
      try {
        const refusal = await outcome(() =>
          queue.work(
            'jobs',
            { transactional: true, localGroupConcurrency: 1 },
            async () => {},
          ),
        );
        for (const n of [1, 2]) {
          await queue.send('jobs', null, { id: id(n), group: { id: 'g1' } });
        }
        await poll(clock);
        return {
          refusal,
          batches: [...held.batches],
          states: await jobStates(queue, 'jobs'),
        };
      } finally {
        held.release();
      }
    });

    // pg-boss stores a queue's local group limit only after the capability
    // assert passes (manager.js:1185-1201, 534-540), so g1 keeps its limit of
    // 2: both workers' polls claim one g1 job each and neither is restored
    // (manager.js:1266-1280).
    assert.deepStrictEqual(observed, {
      refusal: refused,
      batches: [[id(1)], [id(2)]],
      states: [
        { id: id(1), state: 'active' },
        { id: id(2), state: 'active' },
      ],
    });
  });

  it('read work options from the copy checkWorkArgs makes, so inherited ones are ignored', async () => {
    const observed = await Parity.assertSame(async ({ queue, clock }) => {
      await queue.start();
      await queue.createQueue('jobs');
      for (const n of [1, 2]) {
        await queue.send('jobs', null, { id: id(n) });
      }
      const batches: string[][] = [];
      const registered = await outcome(() =>
        callUntyped(
          queue,
          'work',
          'jobs',
          Object.create({ transactional: true, batchSize: 2 }),
          async (jobs: Job<unknown>[]) => {
            batches.push(jobs.map((job) => job.id).sort());
          },
        ),
      );
      await flush(clock);
      return { registered, batches, states: await jobStates(queue, 'jobs') };
    });

    // checkWorkArgs spreads the options into a copy (attorney.js:371), which
    // keeps own properties only, and work() reads that copy
    // (manager.js:1177-1181): the worker is neither transactional nor batched.
    assert.deepStrictEqual(observed, {
      registered: 'resolved',
      batches: [[id(1)]],
      states: [
        { id: id(1), state: 'completed' },
        { id: id(2), state: 'created' },
      ],
    });
  });
});
