import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { describe } from 'node:test';

import { Latch, untilAborted } from '@zukhruf/async';
import { test } from '@zukhruf/parameterized-test';
import { NodeCommand } from '@zukhruf/process';

import {
  ChildProcessConnection,
  Client,
  ClientWarning,
  ConnectionClosedError,
  ConnectionLostError,
  ConnectionSupervisor,
  ErrorCodec,
  type RpcMessage,
  Server,
  WorkerConnection,
} from '../index.ts';
import { isVoid } from '../testing/is-void.ts';
import { scriptedPeer } from '../testing/scripted-peer.ts';
import {
  report,
  serving,
  servingPeers,
  startAsker,
  startThread,
  tag,
  threadConnector,
} from '../testing/threads.ts';

const rpcUrl = new URL('../index.ts', import.meta.url);

const isString = (answer: unknown): answer is string =>
  typeof answer === 'string';
/** How many pipes keep a process alive, in a list of `process.getActiveResourcesInfo()`. */
const pipes = (resources: unknown) =>
  Array.isArray(resources)
    ? resources.filter((resource) => resource === 'PipeWrap').length
    : Number.NaN;
const noParams = (params: readonly unknown[]): params is [] =>
  params.length === 0;
const withNoPrototype = (): unknown => Object.create(null);
const isAnything = (_answer: unknown): _answer is unknown => true;
/** The error that a worker's port throws for a value that the structured clone refuses. */
const isDataCloneError = (error: unknown) =>
  error instanceof DOMException && error.name === 'DataCloneError';
/** An object of Error.prototype, as Node's serializer gives a thread's error: it lacks the slot that Error.isError reads. */
const isErrorObject = (value: unknown): value is Error =>
  typeof value === 'object' &&
  value !== null &&
  Object.getPrototypeOf(value) === Error.prototype;

/** A thread that answers `echo` with its value and `heard` with how many echoes it ran, and reports each `record`. */
const echoing = serving(
  `(() => { let heard = 0; return { echo: (value) => (heard++, value), heard: () => heard, record: (word) => parentPort.postMessage({ recorded: word }) }; })()`,
  `{ echo: (p) => p.length === 1, heard: (p) => p.length === 0, record: (p) => p.length === 1 }`,
);

interface Echoing {
  echo(value: unknown): unknown;
  heard(): number;
  record(word: unknown): void;
}

const echoingAnswers = {
  echo: isAnything,
  heard: (answer: unknown): answer is number => typeof answer === 'number',
};

describe('A call whose connection is lost', () => {
  test('rejects with ConnectionLostError as soon as the thread exits, before a new thread is there', async (t) => {
    // Arrange: a thread whose method ends the thread; no second thread ever comes.
    await using threads = threadConnector<RpcMessage>(
      serving(
        `{ exit: () => process.exit(0) }`,
        `{ exit: (p) => p.length === 0 }`,
      ),
      1,
    );
    const link = new ConnectionSupervisor(threads.connector);
    await using client = new Client<{ exit(): Promise<void> }>(link, {
      errors: new ErrorCodec([]),
      answers: { exit: isVoid },
    });

    // Act
    const call = client.call('exit', []);

    // Assert
    await assert.rejects(untilAborted(call, t.signal), ConnectionLostError);
    assert.equal(
      link.status,
      'connecting',
      'The call must reject while no thread is there to answer it',
    );
  });

  test('rejects with ConnectionLostError when the connector has no peer left to connect to', async (t) => {
    // Arrange: a connector that finds no peer, so the supervisor becomes unavailable.
    const link = new ConnectionSupervisor<RpcMessage>({
      connect: async () => undefined,
    });
    await using client = new Client<{ ping(): string }>(link, {
      errors: new ErrorCodec([]),
      answers: { ping: isString },
    });
    const unavailable = once(link, 'unavailable');

    // Act
    const rejected = assert.rejects(
      untilAborted(client.call('ping', []), t.signal),
      ConnectionLostError,
    );

    // Assert
    await untilAborted(unavailable, t.signal);
    await rejected;
  });

  test('is not sent again on the next connection, and a later call is answered by the new thread', async (t) => {
    // Arrange: each thread's `exit` ends that thread, and `ping` answers.
    await using threads = threadConnector<RpcMessage>(
      serving(
        `{ exit: () => process.exit(0), ping: () => 'pong' }`,
        `{ exit: (p) => p.length === 0, ping: (p) => p.length === 0 }`,
      ),
    );
    await using client = new Client<{ exit(): Promise<void>; ping(): string }>(
      new ConnectionSupervisor(threads.connector),
      { errors: new ErrorCodec([]), answers: { exit: isVoid, ping: isString } },
    );
    await assert.rejects(
      untilAborted(client.call('exit', []), t.signal),
      ConnectionLostError,
    );

    // Act
    const answer = await untilAborted(client.call('ping', []), t.signal);

    // Assert: an `exit` sent again would have ended the second thread too.
    assert.equal(answer, 'pong');
    assert.equal(threads.threads.length, 2, 'Only one thread must have ended');
  });

  void test.each(
    [
      {
        thread: 'throws an error that nothing in it catches',
        body: `throw Object.assign(new Error('boom'), { code: 'E_BOOM' });`,
        cause: { class: 'Error', code: 'E_BOOM', message: 'boom' },
      },
      {
        thread: 'cannot load a module',
        body: `await import('@zukhruf/no-such-package');`,
        cause: {
          class: 'Error',
          code: 'ERR_MODULE_NOT_FOUND',
          message: "Cannot find package '@zukhruf/no-such-package'",
        },
      },
    ],
    (row) =>
      test(`has the error as its cause when its thread ${row.thread}, the error that the thread's own 'error' listener hears`, async (t) => {
        // Arrange: the call goes out on the port at once, and the thread ends before it answers.
        await using thread = startThread(row.body);
        const heard: unknown[] = [];
        thread.on('error', (error) => {
          heard.push(error);
        });
        await using client = new Client<{ ping(): string }>(
          new ConnectionSupervisor(new WorkerConnection(thread, { tag })),
          { errors: new ErrorCodec([]), answers: { ping: isString } },
        );

        // Act
        const lost: unknown = await untilAborted(
          client.call('ping', []),
          t.signal,
        ).catch((error: unknown) => error);

        // Assert: rpc ADR 0007, the loss names why, as Piscina rejects a lost worker's task with its error.
        assert.ok(lost instanceof ConnectionLostError);
        const cause = lost.cause;
        // A thread's error crosses by Node's serializer, which gives an object of Error.prototype without the slot that Error.isError reads.
        assert.ok(isErrorObject(cause));
        const code: unknown = Reflect.get(cause, 'code');
        assert.deepEqual(
          {
            class: cause.constructor.name,
            code,
            message: cause.message.slice(0, row.cause.message.length),
          },
          row.cause,
        );
        assert.equal(heard.length, 1);
        assert.equal(
          heard[0],
          cause,
          "The cause must be the error that the thread's 'error' listener heard",
        );
      }),
  );

  test('has an Error that names the exit code as its cause when its thread exits by itself', async (t) => {
    // Arrange
    await using thread = startThread('process.exit(3);');
    await using client = new Client<{ ping(): string }>(
      new ConnectionSupervisor(new WorkerConnection(thread, { tag })),
      { errors: new ErrorCodec([]), answers: { ping: isString } },
    );

    // Act
    const lost: unknown = await untilAborted(
      client.call('ping', []),
      t.signal,
    ).catch((error: unknown) => error);

    // Assert: rpc ADR 0007, as Piscina's "worker exited with code".
    assert.ok(lost instanceof ConnectionLostError);
    assert.ok(Error.isError(lost.cause));
    assert.equal(lost.cause.message, 'The worker thread exited with code 3.');
  });

  test('has no cause when its child process is killed after the call reached it, because the IPC channel closes before the end of the child is known', async (t) => {
    // Arrange: a child that tells when the call reached it, and never answers.
    const admitted = Promise.withResolvers<ChildProcess>();
    await using peer = await new NodeCommand(
      `process.on('message', () => process.send({ type: 'reached' }));`,
      { name: 'peer', env: process.env, clock: globalThis },
    ).start({ admit: admitted.resolve, signal: t.signal });
    await using client = new Client<{ ping(): string }>(
      new ConnectionSupervisor(
        new ChildProcessConnection(await admitted.promise, { tag }),
      ),
      { errors: new ErrorCodec([]), answers: { ping: isString } },
    );
    const call = client.call('ping', []);
    await peer.next('reached', { signal: t.signal });

    // Act
    peer.process.signal('SIGKILL');
    const lost: unknown = await untilAborted(call, t.signal).catch(
      (error: unknown) => error,
    );

    // Assert: rpc ADR 0007, a reason made up from a code that is not known yet would mislead.
    assert.ok(lost instanceof ConnectionLostError);
    assert.equal(Object.hasOwn(lost, 'cause'), false);
  });

  test("has no cause in a child whose parent disconnects its IPC channel, and the link's disconnected hears no reason, because 'disconnect' tells none", async (t) => {
    // Arrange: the parent disconnects the channel once the child's call reached it.
    // The channel is gone, so the child reports on stdout.
    await using asker = await new NodeCommand(
      `
        import * as rpc from ${JSON.stringify(rpcUrl.href)};
        const link = new rpc.ConnectionSupervisor(new rpc.ProcessChannelConnection(process.send.bind(process), { tag: ${JSON.stringify(tag)} }));
        const heard = [];
        link.on('disconnected', (reason) => { heard.push(reason === undefined ? 'none' : String(reason)); });
        const client = new rpc.Client(link, { errors: new rpc.ErrorCodec([]), answers: { ping: (answer) => typeof answer === 'string' } });
        const lost = await client.call('ping', []).catch((error) => error);
        console.log(JSON.stringify({ lost: lost.constructor.name, hasCause: Object.hasOwn(lost, 'cause'), disconnected: heard }));
      `,
      { name: 'asker', env: process.env, clock: globalThis },
    ).start({
      admit: (child) => {
        child.once('message', () => child.disconnect());
      },
      signal: t.signal,
    });

    // Act
    const reported: unknown[] = [];
    for await (const line of asker.process.lines()) {
      reported.push(JSON.parse(line));
      break;
    }

    // Assert: rpc ADR 0007, the loss came through 'disconnected', with no reason, so the call has no cause.
    assert.deepEqual(
      reported,
      [
        {
          lost: 'ConnectionLostError',
          hasCause: false,
          disconnected: ['none'],
        },
      ],
      asker.process.stderrTail(),
    );
  });

  // Kept as a double: a real channel reports its close too, and which of the two reaches the supervisor first is a race (rpc ADR 0007).
  test("has as its cause the rejection of a send to a connection whose peer is gone before the connection reports its close, the reason that the link's disconnected hears", async (t) => {
    // Arrange: a connection that rejects each send, as an adapter rejects a send to a dead peer (rpc ADR 0005), and never emits close.
    const refusal = new ConnectionClosedError({ cause: new Error('EPIPE') });
    const peer = scriptedPeer<RpcMessage>(async () => {
      throw refusal;
    });
    const link = new ConnectionSupervisor(peer.connection);
    const heard: unknown[] = [];
    link.on('disconnected', (reason) => {
      heard.push(reason);
    });
    await using client = new Client<{ ping(): string }>(link, {
      errors: new ErrorCodec([]),
      answers: { ping: isString },
    });

    // Act
    const lost: unknown = await untilAborted(
      client.call('ping', []),
      t.signal,
    ).catch((error: unknown) => error);

    // Assert
    assert.ok(lost instanceof ConnectionLostError);
    assert.equal(lost.cause, refusal);
    assert.equal(heard.length, 1);
    assert.equal(heard[0], refusal);
  });

  test("leaves the thread's error to the host: a host that does not listen to its thread's 'error' still ends with it", async (t) => {
    // Arrange: a host whose thread throws, with a WorkerConnection on it and no 'error' listener.
    await using host = await new NodeCommand(
      `
        import { Worker } from 'node:worker_threads';
        import * as rpc from ${JSON.stringify(rpcUrl.href)};
        const thread = new Worker("throw new Error('boom from the thread')", { eval: true });
        new rpc.ConnectionSupervisor(new rpc.WorkerConnection(thread, { tag: ${JSON.stringify(tag)} })).open();
        // A host that the error did not end exits by itself, with 0.
        setTimeout(() => process.exit(0), 10_000);
      `,
      { name: 'host', env: process.env, clock: globalThis },
    ).start({ signal: t.signal });

    // Act
    const end = await untilAborted(host.process.ended, t.signal);

    // Assert: listening to 'error' would handle the error, and the host would run on without its thread.
    assert.deepEqual(end, { exitCode: 1 });
    assert.match(host.process.stderrTail(), /boom from the thread/);
  });
});

describe('A call that the peer answers with an error of no encoded shape', () => {
  void test.each(
    [
      { shape: 'a number', error: 1 },
      { shape: 'null', error: null },
      {
        shape: 'an encoded error whose message is an object',
        error: { name: 'Error', message: {}, stack: undefined, fields: {} },
      },
    ],
    ({ shape, error }) =>
      test(`rejects with a TypeError that names the method, and the next call is answered, when the error is ${shape}`, async (t) => {
        // Arrange: a peer that is no Server of this package.
        const peer = scriptedPeer<RpcMessage>(async (message) => {
          if (!('method' in message)) return;
          peer.deliver(
            message.method === 'fail'
              ? { id: message.id, error }
              : { id: message.id, result: 'pong' },
          );
        });
        await using client = new Client<{
          fail(): Promise<void>;
          ping(): string;
        }>(new ConnectionSupervisor(peer.connection), {
          errors: new ErrorCodec([]),
          answers: { fail: isVoid, ping: isString },
        });

        // Act
        const failure: unknown = await untilAborted(
          client.call('fail', []),
          t.signal,
        ).catch((reason: unknown) => reason);

        // Assert
        assert.ok(failure instanceof TypeError, String(failure));
        assert.equal(
          failure.message,
          'The peer answered "fail" with an error that is no encoded error.',
        );
        assert.equal(
          await untilAborted(client.call('ping', []), t.signal),
          'pong',
        );
      }),
  );
});

describe('A call that waits', () => {
  test('keeps its process alive until its answer, and the process exits by itself once no call waits', async (t) => {
    // Arrange: a process asks twice, and reports what keeps it alive after the first answer and while the second call waits.
    // Its IPC channel is listed as one more `PipeWrap`, beside its stderr pipe, only while the channel is ref'd; a small `process.send` of its own adds none.
    const second = Promise.withResolvers<string>();
    let pings = 0;
    await using asker = await startAsker(
      `
				await client.call('ping', []);
				const idle = process.getActiveResourcesInfo();
				const second = client.call('ping', []);
				process.send({ type: 'waiting', idle, waiting: process.getActiveResourcesInfo() });
				process.send({ type: 'answer', answer: await second });
			`,
      `{ ping: (answer) => typeof answer === 'string' }`,
      {
        admit: (child) =>
          new Server(
            { ping: () => (++pings === 1 ? 'first' : second.promise) },
            { methods: { ping: noParams }, errors: new ErrorCodec([]) },
          ).serve(
            new ConnectionSupervisor(
              new ChildProcessConnection(child, { tag }),
            ),
          ),
        signal: t.signal,
      },
    );
    const reported = await asker.next('waiting', { signal: t.signal });

    // Act
    second.resolve('pong');

    // Assert
    assert.equal(
      pipes(reported.waiting) - pipes(reported.idle),
      1,
      'A call that waits must keep its process alive through its channel',
    );
    assert.equal(
      (await asker.next('answer', { signal: t.signal })).answer,
      'pong',
    );
    assert.deepEqual(
      await untilAborted(asker.process.ended, t.signal),
      { exitCode: 0 },
      asker.process.stderrTail(),
    );
  });

  test('whose signal aborts rejects with the reason, and no longer keeps its process alive although no answer came', async (t) => {
    // Arrange: this process never answers; the asker stops waiting after 50 ms.
    await using asker = await startAsker(
      `
				const reason = await client.call('hang', [], { signal: AbortSignal.timeout(50) }).catch((error) => error.name);
				process.send({ type: 'reason', reason });
			`,
      `{ hang: (answer) => answer === undefined }`,
      {
        admit: (child) =>
          new Server(
            { hang: () => new Promise<void>(() => {}) },
            { methods: { hang: noParams }, errors: new ErrorCodec([]) },
          ).serve(
            new ConnectionSupervisor(
              new ChildProcessConnection(child, { tag }),
            ),
          ),
        signal: t.signal,
      },
    );

    // Act
    const reported = await asker.next('reason', { signal: t.signal });

    // Assert
    assert.equal(reported.reason, 'TimeoutError');
    assert.deepEqual(
      await untilAborted(asker.process.ended, t.signal),
      { exitCode: 0 },
      asker.process.stderrTail(),
    );
  });
});

describe('An answer', () => {
  test('that its check refuses rejects the call with a TypeError', async (t) => {
    // Arrange: the thread answers a number where the client expects a string.
    await using threads = threadConnector<RpcMessage>(
      serving(`{ name: () => 42 }`, `{ name: (p) => p.length === 0 }`),
    );
    await using client = new Client<{ name(): string }>(
      new ConnectionSupervisor(threads.connector),
      { errors: new ErrorCodec([]), answers: { name: isString } },
    );

    // Act
    const call = client.call('name', []);

    // Assert
    await assert.rejects(untilAborted(call, t.signal), TypeError);
  });
});

describe('A notification', () => {
  test('made before the connection opens goes once it opens', async (t) => {
    // Arrange: the thread reports each notification it runs.
    await using threads = threadConnector<RpcMessage>(
      serving(
        `{ record: (word) => parentPort.postMessage({ recorded: word }) }`,
        `{ record: (p) => p.length === 1 && typeof p[0] === 'string' }`,
      ),
    );
    await using client = new Client<{ record(word: string): void }>(
      new ConnectionSupervisor(threads.connector),
      { errors: new ErrorCodec([]), answers: {} },
    );

    // Act
    client.notify('record', ['first']);

    // Assert
    const thread = threads.threads[0];
    assert.ok(thread, 'The notification must open the connection');
    assert.deepEqual(await report(thread, t.signal), { recorded: 'first' });
  });

  test('made before the connection opens, and one made as it opens, arrive in the order they were made', async (t) => {
    // Arrange: the thread reports each notification it runs; a host hears of the connection before the client does, and notifies then.
    await using threads = threadConnector<RpcMessage>(
      serving(
        `{ record: (word) => parentPort.postMessage({ recorded: word }) }`,
        `{ record: (p) => p.length === 1 && typeof p[0] === 'string' }`,
      ),
    );
    const link = new ConnectionSupervisor(threads.connector);
    link.on('connected', () => client.notify('record', ['third']));
    await using client = new Client<{ record(word: string): void }>(link, {
      errors: new ErrorCodec([]),
      answers: {},
    });

    // Act
    client.notify('record', ['first']);
    client.notify('record', ['second']);

    // Assert
    const thread = threads.threads[0];
    assert.ok(thread, 'The notifications must open the connection');
    const recorded: unknown[] = [];
    const all = new Latch();
    thread.on('message', (message: unknown) => {
      if (typeof message !== 'object' || message === null) return;
      if (!('recorded' in message)) return;
      if (recorded.push(message) === 3) all.open();
    });
    await untilAborted(all.wait(), t.signal);
    assert.deepEqual(recorded, [
      { recorded: 'first' },
      { recorded: 'second' },
      { recorded: 'third' },
    ]);
  });

  test('queued before the connection opens lets its process exit by itself once it went out', async (t) => {
    // Arrange: a process whose only work is one notification, made before its connection opens.
    const recorded = Promise.withResolvers<string>();
    await using asker = await startAsker(
      `client.notify('record', ['went']);`,
      `{}`,
      {
        admit: (child) =>
          new Server(
            { record: (word: string) => recorded.resolve(word) },
            {
              methods: {
                record: (params): params is [string] =>
                  params.length === 1 && typeof params[0] === 'string',
              },
              errors: new ErrorCodec([]),
            },
          ).serve(
            new ConnectionSupervisor(
              new ChildProcessConnection(child, { tag }),
            ),
          ),
        signal: t.signal,
      },
    );

    // Act
    const word = await untilAborted(recorded.promise, t.signal);

    // Assert
    assert.equal(word, 'went');
    assert.deepEqual(
      await untilAborted(asker.process.ended, t.signal),
      { exitCode: 0 },
      asker.process.stderrTail(),
    );
  });
});

describe('A client that ends', () => {
  test('rejects a call that waits, and each later call, with ConnectionLostError when it is disposed', async (t) => {
    // Arrange: the thread never answers `hang`.
    await using threads = threadConnector<RpcMessage>(
      serving(
        `{ hang: () => new Promise(() => {}) }`,
        `{ hang: (p) => p.length === 0 }`,
      ),
    );
    const client = new Client<{ hang(): Promise<void> }>(
      new ConnectionSupervisor(threads.connector),
      { errors: new ErrorCodec([]), answers: { hang: isVoid } },
    );
    const waiting = client.call('hang', []);

    // Act
    await client[Symbol.asyncDispose]();

    // Assert
    await assert.rejects(untilAborted(waiting, t.signal), ConnectionLostError);
    await assert.rejects(client.call('hang', []), ConnectionLostError);
  });

  test('rejects a call that waits with the error of a connect that failed', async (t) => {
    // Arrange
    const refused = new Error('EACCES');
    await using client = new Client<{ ping(): string }>(
      new ConnectionSupervisor<RpcMessage>({
        connect: () => Promise.reject(refused),
      }),
      { errors: new ErrorCodec([]), answers: { ping: isString } },
    );

    // Act
    const call = client.call('ping', []);

    // Assert
    await assert.rejects(
      untilAborted(call, t.signal),
      (error) => error === refused,
    );
  });
});

describe('A value that the channel refuses', () => {
  test("in a call over a worker's port rejects that call with the port's DataCloneError, sends nothing, and the call beside it and the next call on the same link are answered", async (t) => {
    // Arrange: a link of one connection, so a loss would leave it unavailable; one call is in flight.
    await using thread = startThread(echoing);
    await using client = new Client<Echoing>(
      new ConnectionSupervisor(new WorkerConnection(thread, { tag })),
      { errors: new ErrorCodec([]), answers: echoingAnswers },
    );
    assert.equal(
      await untilAborted(client.call('echo', ['first']), t.signal),
      'first',
    );
    const beside = client.call('echo', ['beside']);

    // Act
    const refused = client.call('echo', [new WeakMap()]);

    // Assert
    await assert.rejects(untilAborted(refused, t.signal), isDataCloneError);
    assert.equal(await untilAborted(beside, t.signal), 'beside');
    assert.equal(
      await untilAborted(client.call('echo', ['next']), t.signal),
      'next',
    );
    assert.equal(
      await untilAborted(client.call('heard', []), t.signal),
      3,
      'The refused call must not reach the thread',
    );
  });

  test("in a call made before the connection opens rejects with the port's DataCloneError once it opens, and the next call is answered", async (t) => {
    // Arrange: a link of one connection that is not open yet.
    await using thread = startThread(echoing);
    await using client = new Client<Echoing>(
      new ConnectionSupervisor(new WorkerConnection(thread, { tag })),
      { errors: new ErrorCodec([]), answers: echoingAnswers },
    );

    // Act: both calls wait for the connection.
    const refused = client.call('echo', [new WeakMap()]);
    const next = client.call('echo', ['next']);

    // Assert
    await assert.rejects(untilAborted(refused, t.signal), isDataCloneError);
    assert.equal(await untilAborted(next, t.signal), 'next');
  });

  test("in a call from a process over its 'advanced' IPC channel rejects with the channel's own Error, the next call is answered, and the process exits by itself", async (t) => {
    // Arrange: the process asks once to open its channel, then with a WeakMap, then once more.
    // Its IPC channel is listed as one more `PipeWrap` only while the channel is ref'd, so a refused call that kept its hold would show as one more.
    await using asker = await startAsker(
      `
				const pipes = () => process.getActiveResourcesInfo().filter((resource) => resource === 'PipeWrap').length;
				await client.call('echo', ['first']);
				const idle = pipes();
				const refused = await client.call('echo', [new WeakMap()]).then(
					() => 'answered',
					(error) => ({ class: error.constructor.name, message: error.message }),
				);
				const held = pipes() - idle;
				const next = await client.call('echo', ['next']);
				process.send({ type: 'calls', refused, held, next });
			`,
      `{ echo: () => true }`,
      {
        admit: (child) =>
          new Server(
            { echo: (value: unknown) => value },
            {
              methods: {
                echo: (params): params is [unknown] => params.length === 1,
              },
              errors: new ErrorCodec([]),
            },
          ).serve(
            new ConnectionSupervisor(
              new ChildProcessConnection(child, { tag }),
            ),
          ),
        signal: t.signal,
      },
    );

    // Act
    const reported = await asker.next('calls', { signal: t.signal });

    // Assert
    assert.deepEqual(
      { refused: reported.refused, held: reported.held, next: reported.next },
      {
        refused: { class: 'Error', message: '#<WeakMap> could not be cloned.' },
        held: 0,
        next: 'next',
      },
    );
    assert.deepEqual(
      await untilAborted(asker.process.ended, t.signal),
      { exitCode: 0 },
      asker.process.stderrTail(),
    );
  });

  test("in a notification on an open link throws the port's DataCloneError at the notify, and the next notification arrives", async (t) => {
    // Arrange: the link is open.
    await using thread = startThread(echoing);
    await using client = new Client<Echoing>(
      new ConnectionSupervisor(new WorkerConnection(thread, { tag })),
      { errors: new ErrorCodec([]), answers: echoingAnswers },
    );
    await untilAborted(client.call('echo', ['open']), t.signal);

    // Act
    const notify = () => client.notify('record', [new WeakMap()]);

    // Assert
    assert.throws(notify, isDataCloneError);
    client.notify('record', ['next']);
    assert.deepEqual(await report(thread, t.signal), { recorded: 'next' });
  });

  test('in a notification that waited for the connection is dropped with a ClientWarning when it goes out, and the notifications after it arrive', async (t) => {
    // Arrange: three notifications wait for the connection; the second has a WeakMap. The tests of a file run at once, so `warnings` also gets those of the other tests, and the cause tells them apart.
    const warnings: unknown[] = [];
    const onWarning = (warning: unknown) => {
      warnings.push(warning);
    };
    process.on('warning', onWarning);
    try {
      await using thread = startThread(echoing);
      await using client = new Client<Echoing>(
        new ConnectionSupervisor(new WorkerConnection(thread, { tag })),
        { errors: new ErrorCodec([]), answers: echoingAnswers },
      );
      const recorded: unknown[] = [];
      const both = new Latch();
      thread.on('message', (message: unknown) => {
        if (typeof message !== 'object' || message === null) return;
        if (!('recorded' in message)) return;
        if (recorded.push(message) === 2) both.open();
      });

      // Act
      client.notify('record', ['first']);
      client.notify('record', [new WeakMap()]);
      client.notify('record', ['third']);

      // Assert
      await untilAborted(both.wait(), t.signal);
      assert.deepEqual(recorded, [
        { recorded: 'first' },
        { recorded: 'third' },
      ]);
      assert.equal(
        await untilAborted(client.call('echo', ['after']), t.signal),
        'after',
      );
      const warning = warnings.find(
        (w) => w instanceof ClientWarning && isDataCloneError(w.cause),
      );
      assert.ok(
        warning instanceof ClientWarning,
        warnings.map(String).join('\n'),
      );
      assert.equal(warning.code, 'ZUKHRUF_RPC_NOTIFICATION_REFUSED');
      assert.equal(warning.detail, 'method: record');
    } finally {
      process.off('warning', onWarning);
    }
  });

  void test.each(
    servingPeers.flatMap((peer) => [
      {
        ...peer,
        refusal: 'an error whose message is a symbol',
        thrown: Object.assign(new Error('m'), { message: Symbol('s') }),
        message:
          'The channel refused a notification that waited for the connection, and the client drops it: Symbol(s)',
      },
      {
        ...peer,
        refusal: 'an error whose message has a toString that throws',
        thrown: Object.assign(new Error('m'), {
          message: {
            toString() {
              throw new Error('no text');
            },
          },
        }),
        message:
          'The channel refused a notification that waited for the connection with a value that has no readable message, and the client drops it.',
      },
      {
        ...peer,
        refusal: 'an object with no prototype',
        thrown: withNoPrototype(),
        message:
          'The channel refused a notification that waited for the connection with a value that has no readable message, and the client drops it.',
      },
    ]),
    ({ channel, start, refusal, thrown, message }) =>
      test(`in a notification that waited for the connection is dropped with a ClientWarning, and the next call is answered, when a getter in it throws ${refusal}, over ${channel}`, async (t) => {
        // Arrange: `warnings` also gets those of the rows that run at the same time, so each row throws a value of its own.
        const warnings: unknown[] = [];
        const onWarning = (warning: unknown) => {
          warnings.push(warning);
        };
        process.on('warning', onWarning);
        try {
          await using peer = await start(
            `{ record() {}, ping: () => 'pong' }`,
            `{ record: (p) => p.length === 1, ping: (p) => p.length === 0 }`,
            t.signal,
          );
          await using client = new Client<{
            record(word: unknown): void;
            ping(): string;
          }>(new ConnectionSupervisor(peer.connection), {
            errors: new ErrorCodec([]),
            answers: { ping: isString },
          });

          // Act
          client.notify('record', [
            {
              get value() {
                throw thrown;
              },
            },
          ]);

          // Assert
          assert.equal(
            await untilAborted(client.call('ping', []), t.signal),
            'pong',
          );
          const warning = warnings.find(
            (w) => w instanceof ClientWarning && w.cause === thrown,
          );
          assert.ok(
            warning instanceof ClientWarning,
            `${warnings.length} other warnings`,
          );
          assert.equal(warning.message, message);
          assert.equal(warning.detail, 'method: record');
        } finally {
          process.off('warning', onWarning);
        }
      }),
  );
});
