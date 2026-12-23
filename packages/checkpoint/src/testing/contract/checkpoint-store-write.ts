import assert from 'node:assert/strict';

import { suite, test } from '@zukhruf/parameterized-test';

import {
  CheckpointFencedError,
  type CheckpointStore,
  ConsumerGroup,
  type Engine,
  type Write,
} from '../../index.ts';
import { position, text } from '../formats.ts';

/**
 * A store whose commit and reset run an output write in their transaction
 * (ADRs 0007 and 0023).
 * `write` adds a row to an output table of the store's database, and
 * `failingWrite` adds the row and then throws. `ran` gives the rows whose
 * write was called, kept outside the database, so a rollback cannot hide a
 * call. `states` counts the rows of the map states in the database.
 */
export type WriteSubject<E extends Engine> = {
  readonly name: string;
  open(): Promise<
    AsyncDisposable & {
      readonly store: CheckpointStore<E>;
      write(row: string): Write<E>;
      failingWrite(row: string, error: Error): Write<E>;
      outputs(): Promise<readonly string[]>;
      states(): Promise<number>;
      ran(): readonly string[];
    }
  >;
};

const inbox = { stream: 'messages', partition: 'inbox' };
const archive = { stream: 'messages', partition: 'archive' };

/** The rules of ADRs 0007, 0008, 0020 and 0023 for the write of a commit and of a reset. */
export function checkpointStoreWriteContract<E extends Engine>(
  subject: WriteSubject<E>,
): void {
  suite(`${subject.name} write`, () => {
    test('a write commits its output with the checkpoint and the map states', async () => {
      await using opened = await subject.open();
      const group = new ConsumerGroup('copy', opened.store);
      const context = await group.claim(inbox, position);
      context.state('seen', text).set('a', 'x');

      await context.commit(1, { write: opened.write('row 1') });

      assert.deepEqual(await opened.outputs(), ['row 1']);
      const reader = await group.claim(inbox, position);
      assert.deepEqual(reader.checkpoint, { position: 1, checkpointId: 1 });
      assert.equal(await reader.state('seen', text).get('a'), 'x');
    });

    test('a write that throws after its output rolls back the output, the checkpoint and the map states, and a retry commits them', async () => {
      await using opened = await subject.open();
      const group = new ConsumerGroup('copy', opened.store);
      const context = await group.claim(inbox, position);
      context.state('seen', text).set('a', 'x');
      const error = new Error('the destination refused the row');

      await assert.rejects(
        context.commit(1, { write: opened.failingWrite('row 1', error) }),
        (thrown) => {
          assert.equal(thrown, error);
          return true;
        },
      );

      assert.deepEqual(await opened.outputs(), []);
      assert.deepEqual(await Array.fromAsync(group.list()), []);
      assert.equal(await opened.states(), 0);
      await context.commit(1, { write: opened.write('row 1') });
      assert.deepEqual(await opened.outputs(), ['row 1']);
      const reader = await group.claim(inbox, position);
      assert.equal(await reader.state('seen', text).get('a'), 'x');
    });

    test('a commit of a fenced claim runs no write', async () => {
      await using opened = await subject.open();
      const group = new ConsumerGroup('copy', opened.store);
      const older = await group.claim(inbox, position);
      await group.claim(inbox, position);

      await assert.rejects(
        older.commit(1, { write: opened.write('zombie row') }),
        CheckpointFencedError,
      );

      assert.deepEqual(opened.ran(), []);
      assert.deepEqual(await opened.outputs(), []);
    });

    test('a reset of a stream commits its write with the removal of each checkpoint and map state', async () => {
      await using opened = await subject.open();
      const group = new ConsumerGroup('copy', opened.store);
      for (const partition of [inbox, archive]) {
        const owner = await group.claim(partition, position);
        owner.state('seen', text).set('a', 'x');
        await owner.commit(1);
      }

      await group.reset(
        { stream: 'messages' },
        { write: opened.write('cleared') },
      );

      assert.deepEqual(await opened.outputs(), ['cleared']);
      assert.deepEqual(await Array.fromAsync(group.list()), []);
      assert.equal(await opened.states(), 0);
    });

    test('a reset whose write throws after its output rejects with that error, keeps the output, the checkpoint and the map states as they were, and its live owner commits', async () => {
      await using opened = await subject.open();
      const group = new ConsumerGroup('copy', opened.store);
      const owner = await group.claim(inbox, position);
      owner.state('seen', text).set('a', 'x');
      await owner.commit(1, { write: opened.write('row 1') });
      const error = new Error('the destination refused the clear');

      await assert.rejects(
        group.reset(inbox, { write: opened.failingWrite('cleared', error) }),
        (thrown) => {
          assert.equal(thrown, error);
          return true;
        },
      );

      assert.deepEqual(opened.ran(), ['row 1', 'cleared']);
      assert.deepEqual(await opened.outputs(), ['row 1']);
      assert.deepEqual(
        (await Array.fromAsync(group.list())).map(({ checkpointId, epoch }) => [
          checkpointId,
          epoch.value,
        ]),
        [[1, owner.epoch.value]],
      );
      assert.equal(await owner.state('seen', text).get('a'), 'x');
      assert.deepEqual(await owner.commit(2), { position: 2, checkpointId: 2 });
    });

    test('a claim that was live before a reset with a write cannot commit after it, and its own write does not run', async () => {
      await using opened = await subject.open();
      const group = new ConsumerGroup('copy', opened.store);
      const owner = await group.claim(inbox, position);

      await group.reset(inbox, { write: opened.write('cleared') });

      await assert.rejects(
        owner.commit(1, { write: opened.write('zombie row') }),
        CheckpointFencedError,
      );
      assert.deepEqual(opened.ran(), ['cleared']);
      assert.deepEqual(await opened.outputs(), ['cleared']);
    });

    test('a reset of a stream that has no checkpoint still runs its write', async () => {
      await using opened = await subject.open();
      const group = new ConsumerGroup('copy', opened.store);

      await group.reset(
        { stream: 'never' },
        { write: opened.write('cleared') },
      );

      assert.deepEqual(await opened.outputs(), ['cleared']);
    });

    test('a reset of one partition with a write leaves the checkpoint, the map states and the owner of the other partitions', async () => {
      await using opened = await subject.open();
      const group = new ConsumerGroup('copy', opened.store);
      await (await group.claim(inbox, position)).commit(1);
      const neighbour = await group.claim(archive, position);
      neighbour.state('seen', text).set('a', 'archive');
      await neighbour.commit(9);

      await group.reset(inbox, { write: opened.write('cleared') });

      assert.deepEqual(await opened.outputs(), ['cleared']);
      assert.deepEqual(
        (await Array.fromAsync(group.list())).map(({ partition }) => partition),
        ['archive'],
      );
      assert.equal(await neighbour.state('seen', text).get('a'), 'archive');
      assert.deepEqual(await neighbour.commit(10), {
        position: 10,
        checkpointId: 2,
      });
    });
  });
}
