import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';

import { Hono } from 'hono';

import { Latch, untilAborted } from '@zukhruf/async';
import type { FencingToken } from '@zukhruf/fencing';
import { describe, test } from '@zukhruf/parameterized-test';
import { NodeCommand } from '@zukhruf/process';
import { waitFor } from '@zukhruf/testing/async';

import { Modes } from '../mutex/acquire-modes/modes.ts';
import { Mutex } from '../mutex/mutex.ts';
import { isRecord } from '../shared/is-record.ts';
import { label, longKey } from '../testing/contract/keys.ts';
import { storeIn } from '../testing/contract/peers.ts';
import type { Host, Subject } from '../testing/contract/subject.ts';
import { mutexUrl } from '../testing/module-urls.ts';
import { strictlyIncreases } from '../testing/strictly-increases.ts';
import * as dockerEngine from '../testing/subjects/docker-engine.ts';
import * as ipc from '../testing/subjects/ipc.ts';
import * as lockFile from '../testing/subjects/lock-file.ts';
import * as mariadb from '../testing/subjects/mariadb.ts';
import * as memory from '../testing/subjects/memory.ts';
import * as mysql from '../testing/subjects/mysql.ts';
import * as postgres from '../testing/subjects/postgres.ts';
import * as socket from '../testing/subjects/socket.ts';
import * as sqlite from '../testing/subjects/sqlite.ts';
import * as sqlserver from '../testing/subjects/sqlserver.ts';
import * as thread from '../testing/subjects/thread.ts';
import * as ticketQueueFile from '../testing/subjects/ticket-queue-file.ts';

/**
 * Resolves once a caller that asks now has had two turns of a free key, one
 * after the other. Each turn is a whole grant and release of the same store,
 * so a wrong grant to a caller that asked before shows by then. Not every
 * store can count its waiters (ADR 0045), so this holds for each of them.
 */
async function twoTurnsOfAnotherKey(mutex: Mutex, signal: AbortSignal) {
  await mutex.acquire('product:43', async () => {}, { signal });
  await mutex.acquire('product:43', async () => {}, { signal });
}

/** Every lock store: one process, one Mutex. */
function singleProcess<H extends Host>(store: Subject<H>): void {
  describe(
    `Single-process mutex with ${store.name}`,
    { todo: store.todo },
    () => {
      test('a failed operation rejects its caller and then allows a waiting operation to run', async (t) => {
        // Arrange: the first operation holds the product until it encounters a storage failure.
        await using fixture = await store.fixture(process.env);
        await using host = await store.open(fixture.location);
        const mutex = new Mutex(host.store);
        const failure = new Error('Storage unavailable');
        const failFirst = new Latch();
        const firstStarted = new Latch();
        const events: string[] = [];
        const operations: Array<Promise<boolean>> = [];

        try {
          // Act: another operation for the same key queues while the first is active, then the first fails.
          const first = mutex.acquire('product:42', async () => {
            events.push('first started');
            firstStarted.open();
            await failFirst.wait();
            await nextTurn();
            events.push('first failed');
            throw failure;
          });
          operations.push(first);
          // The first operation must start when its product has no active operation.
          await untilAborted(
            Promise.race([
              firstStarted.wait(),
              first.then(() => {
                throw new Error(
                  'The first operation settled before it started',
                );
              }),
            ]),
            t.signal,
          );
          operations.push(
            mutex.acquire('product:42', async () => {
              events.push('second started');
              return true;
            }),
          );
          await twoTurnsOfAnotherKey(mutex, t.signal);
          failFirst.open();

          // Assert: the error reaches its caller, and the waiter runs after failure.
          assert.deepEqual(
            await Promise.allSettled(operations),
            [
              { status: 'rejected', reason: failure },
              { status: 'fulfilled', value: true },
            ],
            'The failed operation must reject with its original error, and the waiting operation must resolve true',
          );
          assert.deepEqual(
            events,
            ['first started', 'first failed', 'second started'],
            'The waiting operation must start only after the first operation fails',
          );
        } finally {
          failFirst.open();
          await Promise.allSettled(operations);
        }
      });

      test('handling a failed operation without a waiter keeps the application alive', async (t) => {
        // Arrange: isolate process-level rejection handling from the test runner.
        // All mutex operations still happen inside ONE process and ONE Mutex instance.
        await using fixture = await store.fixture(process.env);
        await using host = await store.open(fixture.location);

        // Act: the application catches a failure, then processes another request later.
        await using application = await new NodeCommand(
          `
					import assert from 'node:assert/strict';
					import { setImmediate as nextTurn } from 'node:timers/promises';
					import { Mutex } from ${JSON.stringify(mutexUrl.href)};

					const mutex = new Mutex(${storeIn(store.process.module, fixture.location)});
					const failure = new Error('Storage unavailable');

					await assert.rejects(
						mutex.acquire('product:42', async () => {
							await nextTurn();
							throw failure;
						}),
						(error) => error === failure,
						'The caller must receive the original error from its failed operation',
					);

					// Nobody joins the queue until after rejection handling has run.
					await nextTurn();
					assert.equal(
						await mutex.acquire('product:42', async () => true),
						true,
						'A later request must succeed after an earlier caller handled its own failure',
					);
				`,
          {
            name: 'application',
            env: process.env,
            clock: globalThis,
            nodeOptions: ['--unhandled-rejections=strict'],
          },
        ).start({
          admit: (child) => store.process.admit(host, child),
          signal: t.signal,
        });
        // The application must finish.
        const end = await untilAborted(application.process.ended, t.signal);

        // Assert: catching a callback error must be enough to keep the app running.
        assert.deepEqual(
          end,
          { exitCode: 0 },
          `The application must survive a handled failure and finish the later request.\n${application.process.stderrTail()}`,
        );
      });

      test('requests for the same product wait until the current operation finishes', async (t) => {
        // Arrange: hold the first operation open until the test releases it.
        await using fixture = await store.fixture(process.env);
        await using host = await store.open(fixture.location);
        const mutex = new Mutex(host.store);
        const finishFirst = new Latch();
        const firstStarted = new Latch();
        let secondStarted = false;
        const operations: Array<Promise<boolean>> = [];

        try {
          // Act: submit a second operation for the resource while the first is active.
          operations.push(
            mutex.acquire('product:42', async () => {
              firstStarted.open();
              await finishFirst.wait();
              return true;
            }),
          );
          // The first operation must start when its product has no active operation.
          await untilAborted(firstStarted.wait(), t.signal);
          operations.push(
            mutex.acquire('product:42', async () => {
              secondStarted = true;
              return false;
            }),
          );
          await twoTurnsOfAnotherKey(mutex, t.signal);

          // Assert: the second callback has not entered while the first is open.
          assert.equal(
            secondStarted,
            false,
            'The second operation entered before the first finished',
          );

          finishFirst.open();
          assert.deepEqual(
            await Promise.allSettled(operations),
            [
              { status: 'fulfilled', value: true },
              { status: 'fulfilled', value: false },
            ],
            'Both operations must finish and return their own results: true for the first, false for the second',
          );
          assert.equal(
            secondStarted,
            true,
            'The waiting operation must run after the first operation finishes',
          );
        } finally {
          finishFirst.open();
          await Promise.allSettled(operations);
        }
      });

      test('three overlapping requests for one product all finish without overlapping callbacks', async (t) => {
        // Arrange: whichever callback enters first stays active while the other requests queue.
        await using fixture = await store.fixture(process.env);
        await using host = await store.open(fixture.location);
        const mutex = new Mutex(host.store);
        const finishFirst = new Latch();
        let entered = 0;
        let active = 0;
        let peakActive = 0;
        const completed: number[] = [];

        // Act: submit the entire burst before letting the first callback finish.
        const outcomes = Promise.allSettled(
          [true, false, true].map((result, index) => {
            return mutex.acquire('product:42', async () => {
              const isFirstToEnter = entered++ === 0;
              active++;
              peakActive = Math.max(peakActive, active);
              try {
                if (isFirstToEnter) await finishFirst.wait();
                await nextTurn();
                completed.push(index);
                return result;
              } finally {
                active--;
              }
            });
          }),
        );

        try {
          await waitFor(
            () =>
              assert.ok(
                entered >= 1,
                'One request must enter while the burst is submitted',
              ),
            { signal: t.signal },
          );
          await twoTurnsOfAnotherKey(mutex, t.signal);
          finishFirst.open();
          // A request that is never granted keeps this await open until the test times out.
          const results = await outcomes;

          // Assert: exclusion must also allow every waiting request to make progress.
          assert.deepEqual(
            results,
            [
              { status: 'fulfilled', value: true },
              { status: 'fulfilled', value: false },
              { status: 'fulfilled', value: true },
            ],
            'Each request in the burst must receive its own callback result',
          );
          assert.equal(
            peakActive,
            1,
            'Callbacks for the same product must never be active at the same time',
          );
          assert.deepEqual(
            completed.sort((a, b) => a - b),
            [0, 1, 2],
            'Every submitted operation must perform its work exactly once',
          );
        } finally {
          finishFirst.open();
          // Do not await outcomes: a deadlocked mutex would hang here instead of failing.
        }
      });

      test('a blocked product does not prevent another product from being processed', async (t) => {
        // Arrange: keep product 42 busy before product 99 is requested.
        await using fixture = await store.fixture(process.env);
        await using host = await store.open(fixture.location);
        const mutex = new Mutex(host.store);
        const finishFirst = new Latch();
        const firstStarted = new Latch();
        const secondFinished = new Latch();
        const operations: Array<Promise<boolean>> = [];

        try {
          operations.push(
            mutex.acquire('product:42', async () => {
              firstStarted.open();
              await finishFirst.wait();
              return true;
            }),
          );
          // Product 42 must be held before product 99 is requested.
          await untilAborted(firstStarted.wait(), t.signal);

          // Act: this operation uses a different resource key.
          operations.push(
            mutex.acquire('product:99', async () => {
              secondFinished.open();
              return true;
            }),
          );

          // Assert: product 99 progressed before product 42 was released.
          // An unrelated product must not be blocked.
          await untilAborted(secondFinished.wait(), t.signal);
          finishFirst.open();
          assert.deepEqual(
            await Promise.allSettled(operations),
            [
              { status: 'fulfilled', value: true },
              { status: 'fulfilled', value: true },
            ],
            'Operations for both independent products must finish successfully once the held operation is released',
          );
        } finally {
          finishFirst.open();
          await Promise.allSettled(operations);
        }
      });

      test('an out-of-stock result does not prevent a later reservation for the same product', async () => {
        // Arrange: initially there is nothing to reserve.
        await using fixture = await store.fixture(process.env);
        await using host = await store.open(fixture.location);
        const mutex = new Mutex(host.store);
        let stock = 0;

        // Act: one request is declined, then stock arrives before the next request.
        const outcomes = Promise.allSettled([
          (async () => {
            const soldOut = await mutex.acquire('product:42', async () => {
              await nextTurn();
              return stock > 0;
            });

            stock = 1;
            const restocked = await mutex.acquire('product:42', async () => {
              await nextTurn();
              if (stock === 0) return false;
              stock--;
              return true;
            });
            return { soldOut, restocked };
          })(),
        ]);

        // A later request that is never granted keeps this await open until the test times out.
        const results = await outcomes;

        // Assert: false is a normal result, and the resource remains usable later.
        assert.deepEqual(
          results,
          [{ status: 'fulfilled', value: { soldOut: false, restocked: true } }],
          'The first caller must receive false and the later caller must receive its fresh true result',
        );
        assert.equal(
          stock,
          0,
          'The later callback must actually reserve the newly available item exactly once',
        );
      });

      void test.each(
        [
          'constructor',
          '__proto__',
          longKey,
          'مخزن'.repeat(75),
          'report-\uD800',
        ],
        (key) =>
          test(`resource name ${label(key)} supports ordinary mutex operations`, async (t) => {
            // Arrange: resource names may come directly from user-supplied names or slugs.
            await using fixture = await store.fixture(process.env);
            await using host = await store.open(fixture.location);
            const mutex = new Mutex(host.store);
            const finishFirst = new Latch();
            const firstStarted = new Latch();
            let secondStarted = false;
            const operations: Array<Promise<boolean>> = [];

            try {
              // Act: two callers use exactly the same resource name.
              operations.push(
                mutex.acquire(key, async () => {
                  firstStarted.open();
                  await finishFirst.wait();
                  return true;
                }),
              );
              // The first operation for the name must start.
              await untilAborted(firstStarted.wait(), t.signal);
              operations.push(
                mutex.acquire(key, async () => {
                  secondStarted = true;
                  return false;
                }),
              );
              await twoTurnsOfAnotherKey(mutex, t.signal);
              assert.equal(
                secondStarted,
                false,
                `The second operation for ${label(key)} must wait for the first`,
              );
              finishFirst.open();
              // A second operation that is never granted keeps this await open until the test times out.
              const results = await Promise.allSettled(operations);

              // Assert: these strings are valid resource names, just like product:42.
              assert.deepEqual(
                results,
                [
                  { status: 'fulfilled', value: true },
                  { status: 'fulfilled', value: false },
                ],
                `Resource name ${label(key)} must work and preserve both callers' results`,
              );
            } finally {
              finishFirst.open();
            }
          }),
      );

      void test.each(
        [
          [`${longKey.slice(1)}1`, `${longKey.slice(1)}2`],
          ['report-\uD800', 'report-\uD801'],
          ['report-\uD800', 'report-�'],
        ] as const,
        ([held, other]) =>
          test(`resource names ${label(held)} and ${label(other)} are separate locks`, async (t) => {
            // Arrange: one caller holds the first name.
            await using fixture = await store.fixture(process.env);
            await using host = await store.open(fixture.location);
            const mutex = new Mutex(host.store);
            const finishHolder = new Latch();
            const holding = new Latch();
            const holder = mutex.acquire(held, async () => {
              holding.open();
              await finishHolder.wait();
            });

            try {
              // The holder of the first name must start.
              await untilAborted(holding.wait(), t.signal);

              // Act: another caller asks for the second name and does not wait.
              const result = await mutex.acquire(other, async () => 'ran', {
                mode: Modes.skipIfBusy(),
              });

              // Assert: names that differ only near their end, or only in a lone surrogate, do not share a lock.
              assert.deepEqual(
                result,
                { acquired: true, value: 'ran' },
                `${label(other)} must be free while ${label(held)} is held`,
              );
            } finally {
              finishHolder.open();
              await holder;
            }
          }),
      );

      // On a case-sensitive file system (Linux) this passes whatever the stores
      // name their files; macOS and Windows fold case and so show the break.
      test('resource names that differ only in letter case are separate locks', async (t) => {
        // Arrange: one caller holds 'Sync'.
        await using fixture = await store.fixture(process.env);
        await using host = await store.open(fixture.location);
        const mutex = new Mutex(host.store);
        const finishHolder = new Latch();
        const holding = new Latch();
        const holder = mutex.acquire('Sync', async () => {
          holding.open();
          await finishHolder.wait();
        });

        try {
          // The holder of 'Sync' must start.
          await untilAborted(holding.wait(), t.signal);

          // Act: other callers ask for 'sync' and 'SYNC' and do not wait.
          const lower = await mutex.acquire('sync', async () => 'ran', {
            mode: Modes.skipIfBusy(),
          });
          const upper = await mutex.acquire('SYNC', async () => 'ran', {
            mode: Modes.skipIfBusy(),
          });

          // Assert
          assert.deepEqual(
            { lower, upper },
            {
              lower: { acquired: true, value: 'ran' },
              upper: { acquired: true, value: 'ran' },
            },
            "'sync' and 'SYNC' must be free while 'Sync' is held",
          );
        } finally {
          finishHolder.open();
          await holder;
        }
      });

      test('two HTTP reservations cannot both buy the last item across an async storage step', async () => {
        // Arrange: this app and its inventory belong only to this test.
        await using fixture = await store.fixture(process.env);
        const app = new Hono();
        await using host = await store.open(fixture.location);
        const mutex = new Mutex(host.store);
        let stock = 1;

        app.post('/reserve', async (c) => {
          const reserved = await mutex.acquire('product:42', async () => {
            const currentStock = stock;
            if (currentStock === 0) return false;

            // Simulate asynchronous storage between reading and saving stock.
            await nextTurn();
            stock = currentStock - 1;
            return true;
          });
          return c.json({ reserved }, reserved ? 201 : 409);
        });

        // Act: both requests start before either response is awaited.
        const reserve = async () => app.request('/reserve', { method: 'POST' });
        const requests = [reserve(), reserve()];

        try {
          const responses = await Promise.all(requests);

          // Assert: exactly one request succeeds, regardless of which one wins.
          assert.deepEqual(
            responses
              .map((response) => response.status)
              .toSorted((one, other) => one - other),
            [201, 409],
            'With one item available, exactly one request must succeed with 201 and the other must return 409',
          );
          const reserved = await Promise.all(
            responses.map(async (response): Promise<unknown> => {
              const body: unknown = await response.json();
              return isRecord(body) ? body.reserved : undefined;
            }),
          );
          assert.equal(
            reserved.filter((value) => value === true).length,
            1,
            'Exactly one response body must confirm a successful reservation',
          );
          assert.equal(
            reserved.filter((value) => value === false).length,
            1,
            'Exactly one response body must report that no item was reserved',
          );
          assert.equal(
            stock,
            0,
            'After one successful reservation, the remaining stock must be zero',
          );
        } finally {
          await Promise.allSettled(requests);
        }
      });

      test('concurrent requests receive fencing tokens that grow in the order the lock was granted', async () => {
        // Arrange: a burst of requests competes for one key.
        await using fixture = await store.fixture(process.env);
        await using host = await store.open(fixture.location);
        const mutex = new Mutex(host.store);
        const grantedTokens: FencingToken[] = [];

        // Act: each holder records its token at the moment it holds the lock.
        await Promise.all(
          Array.from({ length: 5 }, () =>
            mutex.acquire('product:42', async (lease) => {
              grantedTokens.push(lease.token);
              await nextTurn();
            }),
          ),
        );

        // Assert: a later holder always carries a newer token than an earlier one.
        assert.equal(grantedTokens.length, 5, 'Every request must be granted');
        assert.ok(
          strictlyIncreases(grantedTokens.map((token) => token.value)),
          `Tokens must strictly increase in grant order, got ${grantedTokens.join(', ')}`,
        );
      });
    },
  );
}

// Every lock store.
// The rows run one after another: with every row at once, the server-backed
// rows time out on CI's 4-processor runner (#6567).
describe('Single process', () => {
  for (const store of [
    dockerEngine,
    ipc,
    lockFile,
    ticketQueueFile,
    mariadb,
    memory,
    mysql,
    postgres,
    socket,
    sqlite,
    sqlserver,
    thread,
  ])
    singleProcess(store.subject);
});
