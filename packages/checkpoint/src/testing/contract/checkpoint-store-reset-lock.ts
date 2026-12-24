import assert from 'node:assert/strict';

import { suite, test } from '@zukhruf/parameterized-test';

import {
  type CheckpointStore,
  ConsumerGroup,
  type Engine,
  type Write,
} from '../../index.ts';
import { position } from '../formats.ts';

/**
 * A store of an engine whose claim can start while a reset is open, which is
 * not SQLite: its reset ends before another statement can start (ADR 0023).
 * `write` adds a row to an output table of the store's database. `clear` runs
 * `during` in the open transaction, and then empties that table. `waiting`
 * counts the statements of the database that wait for a lock.
 */
export type ResetLockSubject<E extends Engine> = {
  readonly name: string;
  open(): Promise<
    AsyncDisposable & {
      readonly store: CheckpointStore<E>;
      write(row: string): Write<E>;
      clear(during: () => Promise<void>): Write<E>;
      outputs(): Promise<readonly string[]>;
      waiting: () => Promise<number>;
    }
  >;
};

const inbox = { stream: 'messages', partition: 'inbox' };
// Its key hash sorts below that of `inbox`. On SQL Server the claim of a key
// just below a row that the reset holds waits for the lock of that row, so
// only a lower row shows that the lock of the stream makes the claim wait.
const sent = { stream: 'messages', partition: 'sent' };

/** The rules of ADR 0023 for a claim that comes while a reset is open. */
export function checkpointStoreResetLockContract<E extends Engine>(
  subject: ResetLockSubject<E>,
): void {
  suite(`${subject.name} reset lock`, () => {
    void test.each(
      [
        {
          name: 'of a stream with no partition',
          target: { stream: 'messages' },
          existing: [],
        },
        {
          name: 'of a stream that has another partition',
          target: { stream: 'messages' },
          existing: [sent],
        },
        { name: 'of that partition alone', target: inbox, existing: [] },
      ],
      ({ name, target, existing }) =>
        test(`a first claim of a partition during a reset ${name} waits, starts with no checkpoint, and its output stays`, async () => {
          await using opened = await subject.open();
          const group = new ConsumerGroup('copy', opened.store);
          for (const partition of existing)
            await (
              await group.claim(partition, position)
            ).commit(1, { write: opened.write('old row') });
          let reading: Promise<unknown> = Promise.resolve();
          let waited = false;

          await group.reset(target, {
            write: opened.clear(async () => {
              reading = group.claim(inbox, position).then(async (first) => {
                await first.commit(1, { write: opened.write('first row') });
                return first.checkpoint;
              });
              waited = await waits(reading, opened.waiting);
            }),
          });

          assert.equal(await reading, undefined);
          assert.deepEqual(await opened.outputs(), ['first row']);
          assert.deepEqual(
            (await Array.fromAsync(group.list())).map(
              ({ partition, checkpointId }) => [partition, checkpointId],
            ),
            [['inbox', 1]],
          );
          assert.equal(waited, true);
        }),
    );

    test('a first claim of another stream does not wait for a reset, and commits while the reset is open', async () => {
      await using opened = await subject.open();
      const group = new ConsumerGroup('copy', opened.store);
      let waited = true;

      await group.reset(
        { stream: 'messages' },
        {
          write: opened.clear(async () => {
            const reading = group
              .claim({ stream: 'contacts', partition: 'inbox' }, position)
              .then((first) => first.commit(1));
            waited = await waits(reading, opened.waiting);
            if (!waited) await reading;
          }),
        },
      );

      assert.equal(waited, false);
    });

    test('a claim that waits for a reset rejects with the reason of its signal while the reset is open, and raises no epoch', async () => {
      await using opened = await subject.open();
      const group = new ConsumerGroup('copy', opened.store);
      const reason = new Error('the host stops');
      const controller = new AbortController();
      let waited = false;
      let outcome: unknown;

      await group.reset(
        { stream: 'messages' },
        {
          write: opened.clear(async () => {
            const claim = group.claim(inbox, position, {
              signal: controller.signal,
            });
            waited = await waits(claim, opened.waiting);
            controller.abort(reason);
            outcome = await claim.catch((error: unknown) => error);
            // The server ends the cancelled statement after the claim rejects.
            while ((await opened.waiting()) > 0);
          }),
        },
      );

      assert.equal(waited, true);
      assert.equal(outcome, reason);
      assert.equal((await group.claim(inbox, position)).epoch.value, 1n);
    });
  });
}

/** True as soon as a statement waits for a lock, false when the call ends first. */
async function waits(
  call: Promise<unknown>,
  waiting: () => Promise<number>,
): Promise<boolean> {
  // An object, because the compiler keeps `false` of a variable that only a callback sets.
  const state = { ended: false };
  const end = () => {
    state.ended = true;
  };
  void call.then(end, end);
  while (!state.ended) if ((await waiting()) > 0) return true;
  return false;
}
