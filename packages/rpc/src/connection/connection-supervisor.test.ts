import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { describe } from 'node:test';

import { Latch, untilAborted } from '@zukhruf/async';
import { test } from '@zukhruf/parameterized-test';
import { NodeCommand } from '@zukhruf/process';
import { waitFor } from '@zukhruf/testing/async';
import { TestClock } from '@zukhruf/testing/clock';

import { ChildProcessConnection } from '../channel/child-process-connection.ts';
import { WorkerConnection } from '../channel/worker-connection.ts';
import { isRecord } from '../shared/is-record.ts';
import { scriptedConnector, scriptedPeer } from '../testing/scripted-peer.ts';
import { startThread, tag } from '../testing/threads.ts';
import { watch } from '../testing/watch.ts';
import { ConnectionClosedError } from './connection-closed-error.ts';
import { ConnectionSupervisor } from './connection-supervisor.ts';

const supervisorUrl = new URL('./connection-supervisor.ts', import.meta.url);
/** How many pipes keep a process alive, in a list of `process.getActiveResourcesInfo()`. */
const pipes = (resources: unknown) =>
  Array.isArray(resources)
    ? resources.filter((resource) => resource === 'PipeWrap').length
    : Number.NaN;
const processChannelConnectionUrl = new URL(
  '../channel/process-channel-connection.ts',
  import.meta.url,
);

interface Message {
  n: number;
}

/** A supervisor over a scripted connector, and every notification it gave, in order. */
function supervised() {
  const { connector, calls } = scriptedConnector<Message>();
  const supervisor = new ConnectionSupervisor(connector);
  const events: string[] = [];
  supervisor.on('connected', () => {
    events.push('connected');
  });
  // The supervisor carries messages unchecked; this test only ever delivers a Message.
  supervisor.on('message', (message) => {
    events.push(
      isRecord(message) && typeof message.n === 'number'
        ? `message ${message.n}`
        : `unreadable message ${JSON.stringify(message)}`,
    );
  });
  supervisor.on('disconnected', () => {
    events.push('disconnected');
  });
  supervisor.on('unavailable', () => {
    events.push('unavailable');
  });
  supervisor.on('failed', (error) => {
    events.push(`failed: ${String(error)}`);
  });
  return { supervisor, calls, events };
}

describe('Connection supervisor', () => {
  // Kept as a double: a real campaign cannot be held open to land a close inside it (be7d968).
  test('closing while connecting aborts the connect, and finishes only after it settles', async (t) => {
    // Arrange: a connector that settles only when the test says so.
    await using clock = new TestClock(t, 0);
    const connecting = Promise.withResolvers<undefined>();
    let signal: AbortSignal | undefined;
    const supervisor = new ConnectionSupervisor<Message>({
      connect: (abort) => {
        signal = abort;
        return connecting.promise;
      },
    });
    supervisor.open();

    // Act
    const close = supervisor.close();
    const closing = watch(close);
    await clock.tick(0);
    const beforeSettled = closing.now.status;
    connecting.reject(signal?.reason);

    // Assert
    assert.equal(signal?.aborted, true, 'Close must abort the connect');
    assert.equal(
      beforeSettled,
      'pending',
      'Close must wait for the connect it aborted',
    );
    // Close must finish once the connect settles.
    await untilAborted(close, t.signal);
  });

  // Kept as a double: every shipped connector is async, so only a stand-in throws before it returns a promise.
  test('a connector that throws before it returns a promise is reported as failed', async (t) => {
    // Arrange
    const events: string[] = [];
    const supervisor = new ConnectionSupervisor<Message>({
      connect: () => {
        throw new Error('EACCES');
      },
    });
    supervisor.on('failed', (error) => {
      events.push(String(error));
    });

    try {
      // Act
      const failed = once(supervisor, 'failed');
      supervisor.open();

      // Assert
      // The failure must be reported.
      await untilAborted(failed, t.signal);
      assert.deepEqual(events, ['Error: EACCES']);
    } finally {
      await supervisor.close();
    }
  });

  // Kept as a double: a real socket reports a peer's drop as one close, never a close and a failed send together.
  test('a close event and a send to the closed connection count as one loss', async (t) => {
    // Arrange: a connection whose sends reject because its peer is gone, as an adapter rejects them (rpc ADR 0005).
    const { supervisor, calls, events } = supervised();
    const peer = scriptedPeer<Message>(async () => {
      throw new ConnectionClosedError({ cause: new Error('EPIPE') });
    });
    supervisor.open();
    present(calls[0]).resolve(peer.connection);
    // The connection must be reported.
    await untilAborted(once(supervisor, 'connected'), t.signal);

    try {
      // Act: the failed send reports the loss first, and the close event comes after it.
      const lost = once(supervisor, 'disconnected');
      supervisor.send({ n: 1 });
      await untilAborted(lost, t.signal);
      peer.drop();

      // Assert
      assert.deepEqual(events, ['connected', 'disconnected']);
      assert.equal(calls.length, 2, 'One loss must start one reconnect');
      assert.equal(peer.closes, 1, 'The lost connection must be closed');
    } finally {
      await supervisor.close();
    }
  });

  // Kept as a double: a real connection is destroyed when it is replaced, so it delivers nothing late.
  test('messages from a replaced connection are ignored', async (t) => {
    // Arrange: the first connection was lost and replaced.
    const { supervisor, calls, events } = supervised();
    const first = scriptedPeer<Message>();
    const second = scriptedPeer<Message>();
    supervisor.open();
    present(calls[0]).resolve(first.connection);
    // The connection must be reported.
    await untilAborted(once(supervisor, 'connected'), t.signal);
    first.drop();
    present(calls[1]).resolve(second.connection);
    // The replacement must be reported.
    await untilAborted(once(supervisor, 'connected'), t.signal);

    try {
      // Act
      first.deliver({ n: 1 });
      second.deliver({ n: 2 });

      // Assert
      assert.deepEqual(events, [
        'connected',
        'disconnected',
        'connected',
        'message 2',
      ]);
    } finally {
      await supervisor.close();
    }
  });

  // Kept as a double: an adapter that starts unref'd (an IPC channel, a worker port) is handed out once and never replaced.
  test("a replacement is ref'd while a hold is out", async (t) => {
    // Arrange: the open connection is held.
    const { supervisor, calls } = supervised();
    const first = scriptedPeer<Message>();
    const second = scriptedPeer<Message>();
    supervisor.open();
    present(calls[0]).resolve(first.connection);
    // The connection must be reported.
    await untilAborted(once(supervisor, 'connected'), t.signal);
    using _held = supervisor.hold();

    try {
      // Act: the connection is lost and replaced.
      first.drop();
      present(calls[1]).resolve(second.connection);
      // The replacement must be reported.
      await untilAborted(once(supervisor, 'connected'), t.signal);

      // Assert
      assert.equal(
        second.refs.at(-1),
        'ref',
        'The replacement must keep the process alive while the hold is out',
      );
    } finally {
      await supervisor.close();
    }
  });

  // Kept as a double: a real connection reports its close later, never inside send().
  test('send reports false while connecting and when the connection drops during the send', async (t) => {
    // Arrange: a connection that drops on every send.
    const { supervisor, calls } = supervised();
    const peer = scriptedPeer<Message>(async () => {
      peer.drop();
    });
    supervisor.open();

    try {
      // Act
      const whileConnecting = supervisor.send({ n: 1 });
      present(calls[0]).resolve(peer.connection);
      // The connection must be reported.
      await untilAborted(once(supervisor, 'connected'), t.signal);
      const whileDropping = supervisor.send({ n: 2 });

      // Assert
      assert.equal(
        whileConnecting,
        false,
        'Nothing can be sent before a connection is open',
      );
      assert.equal(
        whileDropping,
        false,
        'A send whose connection dropped during it did not reach anyone',
      );
    } finally {
      await supervisor.close();
    }
  });

  // Kept as a double: no public call runs inside the supervisor's 'disconnected' report.
  test('a send made while the loss is reported does not go to the lost connection', async (t) => {
    // Arrange: a listener that sends as soon as it hears of the loss.
    const { connector, calls } = scriptedConnector<Message>();
    const supervisor = new ConnectionSupervisor(connector);
    const first = scriptedPeer<Message>();
    const connected = new Latch();
    let duringLoss: { status: string; sent: boolean } | undefined;
    supervisor.once('connected', () => connected.open());
    supervisor.on('disconnected', () => {
      duringLoss = {
        status: supervisor.status,
        sent: supervisor.send({ n: 1 }),
      };
    });
    supervisor.open();
    present(calls[0]).resolve(first.connection);
    await connected.wait();

    try {
      // Act
      first.drop();

      // Assert
      assert.deepEqual(duringLoss, { status: 'connecting', sent: false });
      assert.deepEqual(first.sent, []);
      await waitFor(
        () => assert.equal(calls.length, 2, 'The supervisor must reconnect'),
        { signal: t.signal },
      );
    } finally {
      await supervisor.close();
    }
  });
});

describe('A process whose supervisor connects over its IPC channel', () => {
  test('a hold taken before open reaches the first connection, so the process stays alive to hear its parent', async (t) => {
    // Arrange: a process holds its supervisor before it opens it, and lets go once it hears its parent; an IPC connection starts without listening.
    const admitted = Promise.withResolvers<ChildProcess>();
    await using waiter = await new NodeCommand(
      `
				import { ConnectionSupervisor } from ${JSON.stringify(supervisorUrl.href)};
				import { ProcessChannelConnection } from ${JSON.stringify(processChannelConnectionUrl.href)};
				const channel = new ProcessChannelConnection(process.send.bind(process), { tag: '@test' });
				const supervisor = new ConnectionSupervisor(channel);
				const held = supervisor.hold();
				supervisor.on('connected', () => process.send({ type: 'connected' }));
				supervisor.on('message', (message) => {
					process.send({ type: 'heard', message });
					held[Symbol.dispose]();
				});
				supervisor.open();
			`,
      { name: 'waiter', env: process.env, clock: globalThis },
    ).start({
      admit: admitted.resolve,
      ready: { message: 'connected' },
      signal: t.signal,
    });
    const child = await admitted.promise;

    // Act
    // A process that exited first gets no message.
    child.send({ '@test': { n: 1 } }, () => undefined);

    // Assert: the process heard its parent, and exited by itself once nobody held its supervisor.
    const heard = await waiter.next('heard', { signal: t.signal });
    assert.deepEqual(heard.message, { n: 1 });
    assert.deepEqual(
      await untilAborted(waiter.process.ended, t.signal),
      { exitCode: 0 },
      waiter.process.stderrTail(),
    );
  });

  test("stays ref'd while one of two holds is out, and lets the process exit once nobody holds it", async (t) => {
    // Arrange: a process holds its supervisor twice, lets go of one hold and then of the other, and reports what keeps it alive at each step.
    // Its IPC channel is listed as one more `PipeWrap`, beside its stderr pipe, only while the channel is ref'd; a small `process.send` of its own adds none.
    await using holder = await new NodeCommand(
      `
				import { once } from 'node:events';
				import { ConnectionSupervisor } from ${JSON.stringify(supervisorUrl.href)};
				import { ProcessChannelConnection } from ${JSON.stringify(processChannelConnectionUrl.href)};
				const channel = new ProcessChannelConnection(process.send.bind(process), { tag: '@test' });
				const supervisor = new ConnectionSupervisor(channel);
				const first = supervisor.hold();
				const second = supervisor.hold();
				supervisor.open();
				await once(supervisor, 'connected');
				const both = process.getActiveResourcesInfo();
				first[Symbol.dispose]();
				const one = process.getActiveResourcesInfo();
				second[Symbol.dispose]();
				process.send({ type: 'resources', both, one, none: process.getActiveResourcesInfo() });
			`,
      { name: 'holder', env: process.env, clock: globalThis },
    ).start({ signal: t.signal });

    // Act
    const reported = await holder.next('resources', { signal: t.signal });

    // Assert
    assert.equal(
      pipes(reported.one) - pipes(reported.none),
      1,
      'The hold that is still out must keep the process alive through its channel',
    );
    assert.equal(
      pipes(reported.both),
      pipes(reported.one),
      'A second hold refs nothing more',
    );
    assert.deepEqual(
      await untilAborted(holder.process.ended, t.signal),
      { exitCode: 0 },
      holder.process.stderrTail(),
    );
  });
});

/** A real adapter to a peer that runs until `lose` ends it. */
interface LosablePeer extends AsyncDisposable {
  readonly connection:
    ChildProcessConnection<Message> | WorkerConnection<Message>;
  lose(): Promise<void>;
}

/** What a supervisor told, in order: each event, and the class of a failure. */
function record(supervisor: ConnectionSupervisor<Message>): string[] {
  const events: string[] = [];
  supervisor.on('connected', () => {
    events.push('connected');
  });
  supervisor.on('disconnected', () => {
    events.push('disconnected');
  });
  supervisor.on('unavailable', () => {
    events.push('unavailable');
  });
  supervisor.on('failed', (error) => {
    events.push(
      `failed: ${Error.isError(error) ? error.constructor.name : typeof error}`,
    );
  });
  return events;
}

describe('A connector that gives a connection it gave before', () => {
  void test.each(
    [
      {
        adapter: 'WorkerConnection',
        loss: 'its thread is terminated',
        start(): Promise<LosablePeer> {
          // A port listener keeps the thread alive until it is terminated.
          const thread = startThread(`parentPort.on('message', () => {});`);
          return Promise.resolve({
            connection: new WorkerConnection<Message>(thread, { tag }),
            async lose() {
              await thread.terminate();
            },
            [Symbol.asyncDispose]: () => thread[Symbol.asyncDispose](),
          });
        },
      },
      {
        adapter: 'ChildProcessConnection',
        loss: 'its child is killed',
        async start(signal: AbortSignal): Promise<LosablePeer> {
          const admitted = Promise.withResolvers<ChildProcess>();
          // A message listener keeps the child alive until it is killed.
          const peer = await new NodeCommand(
            `process.on('message', () => {});`,
            { name: 'peer', env: process.env, clock: globalThis },
          ).start({ admit: admitted.resolve, signal });
          const child = await admitted.promise;
          return {
            connection: new ChildProcessConnection<Message>(child, { tag }),
            async lose() {
              peer.process.signal('SIGKILL');
              await untilAborted(peer.process.ended, signal);
            },
            [Symbol.asyncDispose]: () => peer[Symbol.asyncDispose](),
          };
        },
      },
    ],
    (row) =>
      test(`over a ${row.adapter} whose peer is gone because ${row.loss}, the next attempt fails with a TypeError, so the link is never connected on a dead channel`, async (t) => {
        // Arrange: a connector that gives the same adapter on every connect, and its first connection.
        await using clock = new TestClock(t, 0);
        await using peer = await row.start(t.signal);
        const supervisor = new ConnectionSupervisor<Message>({
          connect: async () => peer.connection,
        });
        const events = record(supervisor);
        try {
          supervisor.open();
          await waitFor(() => assert.notEqual(events.length, 0), {
            signal: t.signal,
          });
          assert.deepEqual(events, ['connected']);

          // Act
          await peer.lose();

          // Assert: rpc ADR 0006, a connection is one-shot, and the supervisor refuses one that it had before.
          await waitFor(
            () =>
              assert.ok(
                events.length >= 3,
                'The loss must be followed by an attempt',
              ),
            { signal: t.signal },
          );
          await clock.tick(0);
          assert.deepEqual(events, [
            'connected',
            'disconnected',
            'failed: TypeError',
          ]);
          assert.equal(
            supervisor.status,
            'idle',
            'A refused connection must not be kept',
          );
        } finally {
          await supervisor.close();
        }
      }),
  );
});

describe('A supervisor of one connection', () => {
  test('is unavailable once that connection is lost, and connects to it no more', async (t) => {
    // Arrange: a supervisor that takes the adapter itself, and its connection.
    await using clock = new TestClock(t, 0);
    await using thread = startThread(`parentPort.on('message', () => {});`);
    const supervisor = new ConnectionSupervisor(
      new WorkerConnection<Message>(thread, { tag }),
    );
    const events = record(supervisor);
    try {
      supervisor.open();
      await waitFor(() => assert.notEqual(events.length, 0), {
        signal: t.signal,
      });
      assert.deepEqual(events, ['connected']);

      // Act
      await thread.terminate();

      // Assert: rpc ADR 0006, as a closed MessageConnection and a disconnected JsonRpc are final.
      await waitFor(
        () => assert.ok(events.length >= 3, 'The loss must end the link'),
        { signal: t.signal },
      );
      await clock.tick(0);
      assert.deepEqual(events, ['connected', 'disconnected', 'unavailable']);
      assert.equal(supervisor.status, 'unavailable');
    } finally {
      await supervisor.close();
    }
  });
});

/** The value, or an error when there is none. */
function present<T>(value: T | null | undefined): T {
  if (value === null || value === undefined)
    throw new Error('The test expects a value here.');
  return value;
}
