import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { MessageChannel } from 'node:worker_threads';

import { untilAborted } from '@zukhruf/async';
import { test } from '@zukhruf/parameterized-test';
import { NodeCommand } from '@zukhruf/process';

import {
  ChildProcessConnection,
  ParentPortConnection,
  WorkerConnection,
} from '../index.ts';
import { report, startThread, tag } from '../testing/threads.ts';

const rpcUrl = new URL('../index.ts', import.meta.url);

/** What an adapter did after its `close()`: what its send settled with, how many of its messages the peer heard, and what it emitted of the peer's next message once ref'd. */
interface AfterClose {
  readonly sent: string;
  readonly heard: unknown;
  readonly emitted: unknown;
}

function settled(send: Promise<void>): Promise<string> {
  return send.then(
    () => 'nothing',
    (error: unknown) =>
      Error.isError(error) ? error.constructor.name : typeof error,
  );
}

/**
 * Source of a thread that counts the messages it hears on its port, and at a
 * `speak` sends one message in the tests' envelope, then reports, outside
 * it, how many it heard. A port keeps its messages in order, so the report
 * comes after that message.
 */
const threadPeer = `
	let heard = 0;
	parentPort.on('message', (message) => {
		if (message?.type !== 'speak') return void heard++;
		parentPort.postMessage({ ${JSON.stringify(tag)}: 'spoken' });
		parentPort.postMessage({ type: 'spoke', heard });
	});
`;

void test.each(
  [
    {
      connection: 'WorkerConnection',
      async afterClose(signal: AbortSignal): Promise<AfterClose> {
        await using thread = startThread(threadPeer);
        const connection = new WorkerConnection(thread, { tag });
        const emitted: unknown[] = [];
        connection.on('message', (message) => {
          emitted.push(message);
        });

        await connection.close();
        const sent = await settled(connection.send({ n: 1 }));
        connection.ref();
        thread.postMessage({ type: 'speak' });

        const spoke = await report(thread, signal);
        assert.ok('heard' in spoke, 'The peer must report what it heard');
        return { sent, heard: spoke.heard, emitted };
      },
    },
    {
      connection: 'ChildProcessConnection',
      async afterClose(signal: AbortSignal): Promise<AfterClose> {
        const admitted = Promise.withResolvers<ChildProcess>();
        await using peer = await new NodeCommand(
          `
						let heard = 0;
						process.on('message', (message) => {
							if (message?.type !== 'speak') return void heard++;
							process.send({ ${JSON.stringify(tag)}: 'spoken' });
							process.send({ type: 'spoke', heard });
						});
					`,
          { name: 'peer', env: process.env, clock: globalThis },
        ).start({ admit: admitted.resolve, signal });
        const connection = new ChildProcessConnection(await admitted.promise, {
          tag,
        });
        const emitted: unknown[] = [];
        connection.on('message', (message) => {
          emitted.push(message);
        });

        await connection.close();
        const sent = await settled(connection.send({ n: 1 }));
        connection.ref();
        peer.send({ type: 'speak' });

        const spoke = await peer.next('spoke', { signal });
        return { sent, heard: Number(spoke.heard), emitted };
      },
    },
    {
      connection: 'ParentPortConnection',
      async afterClose(signal: AbortSignal): Promise<AfterClose> {
        const { port1, port2 } = new MessageChannel();
        try {
          // The peer of threadPeer, on the other port of this thread.
          let heard = 0;
          port2.on('message', (message: { type?: string } | undefined) => {
            if (message?.type !== 'speak') {
              heard++;
              return;
            }
            port2.postMessage({ [tag]: 'spoken' });
            port2.postMessage({ type: 'spoke', heard });
          });
          const spoken = Promise.withResolvers<{ heard: number }>();
          port1.on('message', (message: { type?: string; heard: number }) => {
            if (message.type === 'spoke') spoken.resolve(message);
          });
          const connection = new ParentPortConnection(port1, { tag });
          const emitted: unknown[] = [];
          connection.on('message', (message) => {
            emitted.push(message);
          });
          connection.ref();

          await connection.close();
          const sent = await settled(connection.send({ n: 1 }));
          connection.ref();
          port1.postMessage({ type: 'speak' });

          const spoke = await untilAborted(spoken.promise, signal);
          return { sent, heard: spoke.heard, emitted };
        } finally {
          port1.close();
          port2.close();
        }
      },
    },
    {
      connection: 'ProcessChannelConnection',
      async afterClose(signal: AbortSignal): Promise<AfterClose> {
        // The adapter is the child's end, so the child closes it and reports.
        const admitted = Promise.withResolvers<ChildProcess>();
        // Counted from the spawn, so no message of the child goes uncounted.
        let heard = 0;
        const count = (message: unknown) => {
          if (typeof message === 'object' && message !== null && tag in message)
            heard++;
        };
        await using peer = await new NodeCommand(
          `
						import * as rpc from ${JSON.stringify(rpcUrl.href)};
						const connection = new rpc.ProcessChannelConnection(process.send.bind(process), { tag: ${JSON.stringify(tag)} });
						const emitted = [];
						connection.on('message', (message) => { emitted.push(message); });
						connection.ref();
						await connection.close();
						const sent = await connection.send({ n: 1 }).then(() => 'nothing', (error) => error.constructor.name);
						connection.ref();
						process.on('message', (message) => {
							if (message?.type === 'spoken') process.send({ type: 'emitted', sent, emitted });
						});
						process.send({ type: 'closed' });
					`,
          { name: 'adapter', env: process.env, clock: globalThis },
        ).start({
          admit(child: ChildProcess) {
            child.on('message', count);
            admitted.resolve(child);
          },
          signal,
        });
        const child = await admitted.promise;

        await peer.next('closed', { signal });
        child.send({ [tag]: 'spoken' });
        peer.send({ type: 'spoken' });

        const reported = await peer.next('emitted', { signal });
        return {
          sent: String(reported.sent),
          heard,
          emitted: reported.emitted,
        };
      },
    },
  ],
  (row) =>
    test(`${row.connection}: after close(), a send rejects with ConnectionClosedError and reaches nobody, and the peer's next message is not emitted, even after ref()`, async (t) => {
      // Arrange, act: the adapter is closed, sends once, is ref'd, and its peer speaks.
      const outcome = await row.afterClose(t.signal);

      // Assert: rpc ADR 0006, close() is final.
      assert.deepEqual(outcome, {
        sent: 'ConnectionClosedError',
        heard: 0,
        emitted: [],
      });
    }),
);
