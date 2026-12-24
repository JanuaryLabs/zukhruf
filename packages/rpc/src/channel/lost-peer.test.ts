import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';

import { untilAborted } from '@zukhruf/async';
import { test } from '@zukhruf/parameterized-test';
import { NodeCommand } from '@zukhruf/process';

import { ChildProcessConnection, WorkerConnection } from '../index.ts';
import { startThread, tag } from '../testing/threads.ts';

const rpcUrl = new URL('../index.ts', import.meta.url);

/** What a send settled with: the class of its rejection and the code of the rejection's cause, or the cause's name when it has no code. */
interface Settled {
  readonly rejected: string;
  readonly cause?: string | undefined;
}

function settled(send: Promise<void>): Promise<Settled> {
  return send.then(
    () => ({ rejected: 'nothing' }),
    (error: unknown) => {
      if (!Error.isError(error)) return { rejected: typeof error };
      const { cause } = error;
      if (!Error.isError(cause))
        return { rejected: error.constructor.name, cause: undefined };
      return {
        rejected: error.constructor.name,
        cause:
          'code' in cause && typeof cause.code === 'string'
            ? cause.code
            : cause.name,
      };
    },
  );
}

void test.each(
  [
    {
      connection: 'ChildProcessConnection',
      peer: 'its child has exited',
      cause: 'ERR_IPC_CHANNEL_CLOSED',
      async sendAfterLoss(signal: AbortSignal): Promise<Settled> {
        const admitted = Promise.withResolvers<ChildProcess>();
        await using peer = await new NodeCommand('', {
          name: 'peer',
          env: process.env,
          clock: globalThis,
        }).start({ admit: admitted.resolve, signal });
        const child = await admitted.promise;
        const disconnected = once(child, 'disconnect');
        const connection = new ChildProcessConnection(child, { tag });
        try {
          await untilAborted(peer.process.ended, signal);
          await untilAborted(disconnected, signal);
          return await untilAborted(settled(connection.send({})), signal);
        } finally {
          await connection.close();
        }
      },
    },
    {
      connection: 'ProcessChannelConnection',
      peer: 'the IPC channel of its process is closed',
      cause: 'ERR_IPC_CHANNEL_CLOSED',
      async sendAfterLoss(signal: AbortSignal): Promise<unknown> {
        // The channel is gone, so the child reports on stdout.
        await using peer = await new NodeCommand(
          `
						import * as rpc from ${JSON.stringify(rpcUrl.href)};
						const channel = new rpc.ProcessChannelConnection(process.send.bind(process), { tag: ${JSON.stringify(tag)} });
						process.disconnect();
						const settled = await channel.send({}).then(
							() => ({ rejected: 'nothing' }),
							(error) => ({ rejected: error.constructor.name, cause: error.cause?.code ?? error.cause?.name }),
						);
						console.log(JSON.stringify(settled));
					`,
          { name: 'peer', env: process.env, clock: globalThis },
        ).start({ signal });
        for await (const line of peer.process.lines()) {
          const reported: unknown = JSON.parse(line);
          return reported;
        }
        throw new Error(
          `The peer reported nothing.\n${peer.process.stderrTail()}`,
        );
      },
    },
    {
      connection: 'WorkerConnection',
      peer: 'its worker has exited',
      cause: 'Error',
      async sendAfterLoss(signal: AbortSignal): Promise<Settled> {
        await using thread = startThread('');
        const connection = new WorkerConnection(thread, { tag });
        try {
          await untilAborted(once(thread, 'exit'), signal);
          return await untilAborted(settled(connection.send({})), signal);
        } finally {
          await connection.close();
        }
      },
    },
  ],
  (row) =>
    test(`${row.connection}: a send after ${row.peer} rejects with ConnectionClosedError, caused by ${row.cause}`, async (t) => {
      // Arrange and act: the peer goes, then one send.
      const outcome = await row.sendAfterLoss(t.signal);

      // Assert: ADR 0005, only a lost peer rejects a send, and with ConnectionClosedError.
      assert.deepEqual(outcome, {
        rejected: 'ConnectionClosedError',
        cause: row.cause,
      });
    }),
);

void test('ProcessChannelConnection: a ref() after the IPC channel of its process disconnected adds no listener to the process and keeps no pipe open', async (t) => {
  // Arrange: the child refs the adapter, disconnects its channel and waits for the loss; act: it refs the adapter again.
  // The channel is gone, so the child reports on stdout.
  await using peer = await new NodeCommand(
    `
			import * as rpc from ${JSON.stringify(rpcUrl.href)};
			const connection = new rpc.ProcessChannelConnection(process.send.bind(process), { tag: ${JSON.stringify(tag)} });
			const lost = new Promise((resolve) => connection.once('close', resolve));
			connection.ref();
			process.disconnect();
			await lost;
			const held = () => ({
				message: process.listenerCount('message'),
				disconnect: process.listenerCount('disconnect'),
				resources: process.getActiveResourcesInfo(),
			});
			const before = held();
			connection.ref();
			const after = held();
			console.log(JSON.stringify(before));
			console.log(JSON.stringify(after));
		`,
    { name: 'peer', env: process.env, clock: globalThis },
  ).start({ signal: t.signal });
  const held: unknown[] = [];
  for await (const line of peer.process.lines()) {
    held.push(JSON.parse(line));
    if (held.length === 2) break;
  }

  // Assert: rpc ADR 0006, a lost connection stays lost; a listener or a ref'd channel would keep the child alive.
  assert.equal(
    held.length,
    2,
    `The peer reported ${held.length} of 2 lines.\n${peer.process.stderrTail()}`,
  );
  const [before, after] = held;
  assert.deepEqual(after, before);
});
