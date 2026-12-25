import assert from 'node:assert/strict';

import { suite, test } from '@zukhruf/parameterized-test';

import {
  CheckpointFencedError,
  type CheckpointStore,
  ConsumerGroup,
  type Engine,
} from '../../index.ts';
import { position } from '../formats.ts';

/**
 * A store of an engine that answers over a connection, which is not SQLite.
 * `replied` runs after the reply to each statement outside a transaction, and
 * the store gets the reply when it resolves.
 */
export type ClaimSubject<E extends Engine> = {
  readonly name: string;
  open(
    replied: () => Promise<void>,
  ): Promise<AsyncDisposable & { readonly store: CheckpointStore<E> }>;
};

const inbox = { stream: 'messages', partition: 'inbox' };

/** The rules of the one statement of a claim (ADRs 0008 and 0019). */
export function checkpointStoreClaimContract<E extends Engine>(
  subject: ClaimSubject<E>,
): void {
  suite(`${subject.name} claim`, () => {
    test('a claim waits for one reply, which gives the epoch and the checkpoint', async () => {
      let replies = 0;
      await using opened = await subject.open(async () => {
        replies += 1;
      });
      const group = new ConsumerGroup('copy', opened.store);
      const older = await group.claim(inbox, position);
      await older.commit(1);
      replies = 0;

      const newer = await group.claim(inbox, position);

      assert.equal(replies, 1);
      assert.deepEqual(newer.checkpoint, { position: 1, checkpointId: 1 });
      assert.ok(newer.epoch.isNewerThan(older.epoch));
    });

    test('a commit of the older owner after any reply that a claim waits for is fenced, so the claim gives the last saved checkpoint', async () => {
      let replied = async () => {};
      await using opened = await subject.open(() => replied());
      const group = new ConsumerGroup('copy', opened.store);
      const older = await group.claim(inbox, position);
      await older.commit(1);
      let commits = 0;
      replied = async () => {
        commits += 1;
        await assert.rejects(older.commit(2), CheckpointFencedError);
      };

      const newer = await group.claim(inbox, position);

      assert.ok(commits > 0);
      assert.deepEqual(newer.checkpoint, { position: 1, checkpointId: 1 });
    });

    test('a claim whose signal aborts after the reply resolves, because it took the partition', async () => {
      let replied = async () => {};
      await using opened = await subject.open(() => replied());
      const group = new ConsumerGroup('copy', opened.store);
      await (await group.claim(inbox, position)).commit(1);
      const controller = new AbortController();
      replied = async () => controller.abort(new Error('stopped'));

      const context = await group.claim(inbox, position, {
        signal: controller.signal,
      });

      assert.ok(controller.signal.aborted);
      assert.deepEqual(await context.commit(2), {
        position: 2,
        checkpointId: 2,
      });
    });
  });
}
