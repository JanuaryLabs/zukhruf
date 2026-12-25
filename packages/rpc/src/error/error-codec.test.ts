import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { serialize } from 'node:v8';

import { untilAborted } from '@zukhruf/async';
import { describe, test } from '@zukhruf/parameterized-test';

import {
  ChildProcessConnection,
  Client,
  ConnectionSupervisor,
  type EncodedReason,
  ErrorCodec,
  RemoteSerializationError,
  type RpcMessage,
  Server,
  ServerError,
  WorkerConnection,
  isEncodedReason,
  omittedFields,
} from '../index.ts';
import { isVoid } from '../testing/is-void.ts';
import { present } from '../testing/present.ts';
import {
  type ServingPeer,
  report,
  serving,
  servingPeers,
  startAsker,
  startServer,
  startThread,
  tag,
  threadConnector,
} from '../testing/threads.ts';

/** The send of a peer whose IPC channel carries JSON. */
const sendAsJson =
  '(message, ...rest) => process.send(JSON.parse(JSON.stringify(message)), ...rest)';

const threadsUrl = new URL('../testing/threads.ts', import.meta.url);

/** `failure` and the errors that its causes lead to, in order. */
function errorChain(failure: unknown): Error[] {
  const chain: Error[] = [];
  for (let next = failure; Error.isError(next); next = next.cause) {
    chain.push(next);
  }
  return chain;
}

/** The checks of a peer whose `fail` throws, and whose `ping` tells that the peer still answers. */
const failAndPing = `{ fail: (p) => p.length === 0, ping: (p) => p.length === 0 }`;

/** A client of a `peer` that serves `fail` and `ping`. */
const connectClient = (peer: ServingPeer) =>
  new Client<{ fail(): Promise<void>; ping(): Promise<void> }>(
    new ConnectionSupervisor(peer.connection),
    { errors: new ErrorCodec([]), answers: { fail: isVoid, ping: isVoid } },
  );

/** A thread whose `fail(kind)` throws the thrown value of that kind, and first reports the stack of an error. */
const failing = serving(
  `{
		async fail(kind) {
			class DatabaseError extends Error {
				constructor(message, code, options) {
					super(message, options);
					this.name = 'DatabaseError';
					this.code = code;
				}
			}
			class QuotaError extends Error {
				code = 'Q1';
			}
			const made = {
				listed: () => new DatabaseError('no such table: jobs', 'SQLITE_ERROR', { cause: new TypeError('bad name') }),
				unlisted: () => new QuotaError('over the quota'),
				native: () => new RangeError('out of range'),
				text: () => 'a string',
				abort: () => {
					const controller = new AbortController();
					controller.abort();
					return controller.signal.reason;
				},
				timeout: () => {
					const signal = AbortSignal.timeout(1);
					return new Promise((resolve) => signal.addEventListener('abort', () => resolve(signal.reason)));
				},
				clone: () => {
					try {
						structuredClone(new WeakMap());
					} catch (refusal) {
						return refusal;
					}
				},
				causedDomException: () => new DOMException('stopped', { name: 'AbortError', cause: new DatabaseError('no such table: jobs', 'SQLITE_ERROR') }),
				domExceptionAsCause: () => new Error('the job stopped', { cause: new DOMException('stopped', 'AbortError') }),
				fake: () => Object.defineProperties(Object.create(DOMException.prototype), {
					name: { value: 'AbortError', enumerable: true },
					message: { value: 'stopped', enumerable: true },
				}),
				subclass: () => new (class JobAbort extends DOMException {})('stopped', 'AbortError'),
			}[kind]();
			const thrown = await made;
			if (Error.isError(thrown)) parentPort.postMessage({ stack: thrown.stack });
			throw thrown;
		},
	}`,
  `{ fail: (p) => p.length === 1 && typeof p[0] === 'string' }`,
);

describe('An error that crosses from a thread', () => {
  test('of a listed class arrives as that class with its code, message, stack and cause, and its constructor does not run', async (t) => {
    // Arrange: this end lists a class of the same name, whose constructor counts its runs.
    let constructed = 0;
    class DatabaseError extends Error {
      readonly code: string;
      constructor(message: string, code: string) {
        super(message);
        constructed++;
        this.code = code;
      }
    }
    await using threads = threadConnector<RpcMessage>(failing);
    await using client = new Client<{ fail(kind: string): Promise<void> }>(
      new ConnectionSupervisor(threads.connector),
      { errors: new ErrorCodec([DatabaseError]), answers: { fail: isVoid } },
    );

    // Act
    const call = client.call('fail', ['listed']);
    const stack = report(present(threads.threads[0]), t.signal);
    const failure: unknown = await untilAborted(call, t.signal).catch(
      (error: unknown) => error,
    );
    const reported = await stack;

    // Assert
    assert.ok(failure instanceof DatabaseError, String(failure));
    assert.ok(Error.isError(failure), 'It must be a native error');
    assert.equal(failure.name, 'DatabaseError');
    assert.equal(failure.code, 'SQLITE_ERROR');
    assert.equal(failure.message, 'no such table: jobs');
    assert.deepEqual(
      { stack: failure.stack },
      reported,
      'It must keep the stack of the thread',
    );
    assert.ok(failure.cause instanceof TypeError, String(failure.cause));
    assert.equal(failure.cause.message, 'bad name');
    assert.equal(constructed, 0, 'The constructor of the class must not run');
  });

  test('of a class that this end does not list arrives as a ServerError with its name, message and fields', async (t) => {
    // Arrange
    await using threads = threadConnector<RpcMessage>(failing);
    await using client = new Client<{ fail(kind: string): Promise<void> }>(
      new ConnectionSupervisor(threads.connector),
      { errors: new ErrorCodec([]), answers: { fail: isVoid } },
    );

    // Act
    const failure: unknown = await untilAborted(
      client.call('fail', ['unlisted']),
      t.signal,
    ).catch((error: unknown) => error);

    // Assert
    assert.ok(failure instanceof ServerError, String(failure));
    const code: unknown = Reflect.get(failure, 'code');
    assert.deepEqual(
      { name: failure.name, message: failure.message, code },
      { name: 'QuotaError', message: 'over the quota', code: 'Q1' },
    );
  });

  test('of a native class arrives as that class without a list, and a thrown value that is not an error arrives as it is', async (t) => {
    // Arrange
    await using threads = threadConnector<RpcMessage>(failing);
    await using client = new Client<{ fail(kind: string): Promise<void> }>(
      new ConnectionSupervisor(threads.connector),
      { errors: new ErrorCodec([]), answers: { fail: isVoid } },
    );

    // Act
    const native: unknown = await untilAborted(
      client.call('fail', ['native']),
      t.signal,
    ).catch((error: unknown) => error);
    const text: unknown = await untilAborted(
      client.call('fail', ['text']),
      t.signal,
    ).catch((error: unknown) => error);

    // Assert
    assert.ok(native instanceof RangeError, String(native));
    assert.equal(native.message, 'out of range');
    assert.equal(text, 'a string');
  });

  test('as an object that only has the prototype of DOMException arrives as a thrown value that is not an error, because it is no DOMException', async (t) => {
    // Arrange
    await using threads = threadConnector<RpcMessage>(failing);
    await using client = new Client<{ fail(kind: string): Promise<void> }>(
      new ConnectionSupervisor(threads.connector),
      { errors: new ErrorCodec([]), answers: { fail: isVoid } },
    );

    // Act
    const failure: unknown = await untilAborted(
      client.call('fail', ['fake']),
      t.signal,
    ).catch((error: unknown) => error);

    // Assert
    assert.equal(failure instanceof DOMException, false, String(failure));
    assert.deepEqual(failure, { name: 'AbortError', message: 'stopped' });
  });

  void test.each(
    [
      {
        kind: 'abort',
        of: 'the DOMException AbortError of an aborted signal',
        expected: {
          name: 'AbortError',
          code: 20,
          message: 'This operation was aborted',
        },
      },
      {
        kind: 'timeout',
        of: 'the DOMException TimeoutError of a timed-out signal',
        expected: {
          name: 'TimeoutError',
          code: 23,
          message: 'The operation was aborted due to timeout',
        },
      },
      {
        kind: 'clone',
        of: 'the DOMException DataCloneError of a refused clone',
        expected: {
          name: 'DataCloneError',
          code: 25,
          message: '#<WeakMap> could not be cloned.',
        },
      },
    ],
    ({ kind, of, expected }) =>
      test(`as ${of} arrives as that DOMException, with its code, message and stack, and with no cause`, async (t) => {
        // Arrange
        await using threads = threadConnector<RpcMessage>(failing);
        await using client = new Client<{ fail(kind: string): Promise<void> }>(
          new ConnectionSupervisor(threads.connector),
          { errors: new ErrorCodec([]), answers: { fail: isVoid } },
        );

        // Act
        const call = client.call('fail', [kind]);
        const stack = report(present(threads.threads[0]), t.signal);
        const failure: unknown = await untilAborted(call, t.signal).catch(
          (error: unknown) => error,
        );
        const reported = await stack;

        // Assert
        assert.ok(failure instanceof DOMException, String(failure));
        assert.deepEqual(
          { name: failure.name, code: failure.code, message: failure.message },
          expected,
        );
        assert.deepEqual(
          { stack: failure.stack },
          reported,
          'It must keep the stack of the thread',
        );
        assert.equal(
          Object.hasOwn(failure, 'cause'),
          false,
          'A DOMException made with no cause must arrive with no cause',
        );
      }),
  );

  test('as a DOMException with a cause arrives with its cause, which crosses as any thrown value', async (t) => {
    // Arrange: this end lists the class of the cause, which the structured clone alone would turn into a plain Error with no code.
    class DatabaseError extends Error {
      code = '';
    }
    await using threads = threadConnector<RpcMessage>(failing);
    await using client = new Client<{ fail(kind: string): Promise<void> }>(
      new ConnectionSupervisor(threads.connector),
      { errors: new ErrorCodec([DatabaseError]), answers: { fail: isVoid } },
    );

    // Act
    const failure: unknown = await untilAborted(
      client.call('fail', ['causedDomException']),
      t.signal,
    ).catch((error: unknown) => error);

    // Assert
    assert.ok(failure instanceof DOMException, String(failure));
    assert.equal(failure.name, 'AbortError');
    assert.ok(failure.cause instanceof DatabaseError, String(failure.cause));
    assert.deepEqual(
      { message: failure.cause.message, code: failure.cause.code },
      { message: 'no such table: jobs', code: 'SQLITE_ERROR' },
    );
  });

  test('with a DOMException as its cause arrives with that DOMException as its cause', async (t) => {
    // Arrange
    await using threads = threadConnector<RpcMessage>(failing);
    await using client = new Client<{ fail(kind: string): Promise<void> }>(
      new ConnectionSupervisor(threads.connector),
      { errors: new ErrorCodec([]), answers: { fail: isVoid } },
    );

    // Act
    const failure: unknown = await untilAborted(
      client.call('fail', ['domExceptionAsCause']),
      t.signal,
    ).catch((error: unknown) => error);

    // Assert
    assert.ok(Error.isError(failure), String(failure));
    assert.ok(failure.cause instanceof DOMException, String(failure.cause));
    assert.deepEqual(
      {
        name: failure.cause.name,
        code: failure.cause.code,
        message: failure.cause.message,
      },
      { name: 'AbortError', code: 20, message: 'stopped' },
    );
  });

  test('as a subclass of DOMException arrives as a DOMException of no subclass, as the structured clone gives it', async (t) => {
    // Arrange
    await using threads = threadConnector<RpcMessage>(failing);
    await using client = new Client<{ fail(kind: string): Promise<void> }>(
      new ConnectionSupervisor(threads.connector),
      { errors: new ErrorCodec([]), answers: { fail: isVoid } },
    );

    // Act
    const failure: unknown = await untilAborted(
      client.call('fail', ['subclass']),
      t.signal,
    ).catch((error: unknown) => error);

    // Assert
    assert.ok(failure instanceof DOMException, String(failure));
    assert.equal(Object.getPrototypeOf(failure), DOMException.prototype);
    assert.deepEqual(
      { name: failure.name, code: failure.code, message: failure.message },
      { name: 'AbortError', code: 20, message: 'stopped' },
    );
  });
});

describe('An error with a field that the channel refuses', () => {
  void test.each(
    [
      { value: 'a Response', source: `new Response('busy')` },
      { value: 'a function', source: `() => {}` },
    ],
    ({ value, source }) =>
      test(`arrives with its class, message, name, code and every field that clones, when the field is ${value}, and the thread answers the next call`, async (t) => {
        // Arrange: a BigInt clones, but it is no JSON.
        await using threads = threadConnector<RpcMessage>(
          serving(
            `{
							fail() {
								const error = new TypeError('the real message');
								error.name = 'APICallError';
								throw Object.assign(error, { code: 'E_API', attempts: 3n, refused: ${source} });
							},
							ping() {},
						}`,
            `{ fail: (p) => p.length === 0, ping: (p) => p.length === 0 }`,
          ),
        );
        await using client = new Client<{
          fail(): Promise<void>;
          ping(): Promise<void>;
        }>(new ConnectionSupervisor(threads.connector), {
          errors: new ErrorCodec([]),
          answers: { fail: isVoid, ping: isVoid },
        });

        // Act
        const failure: unknown = await untilAborted(
          client.call('fail', []),
          t.signal,
        ).catch((error: unknown) => error);

        // Assert
        assert.ok(failure instanceof TypeError, String(failure));
        assert.equal(failure.message, 'the real message');
        assert.deepEqual(Object.fromEntries(Object.entries(failure)), {
          name: 'APICallError',
          code: 'E_API',
          attempts: 3n,
        });
        assert.deepEqual(omittedFields(failure), ['refused']);
        await untilAborted(client.call('ping', []), t.signal);
      }),
  );

  void test.each(
    [
      { of: 'an Error', source: `new Error('stopped', { cause: () => {} })` },
      {
        of: 'a DOMException',
        source: `new DOMException('stopped', { name: 'AbortError', cause: () => {} })`,
      },
    ],
    ({ of, source }) =>
      test(`as the cause of ${of} arrives without that cause, and names it`, async (t) => {
        // Arrange
        await using threads = threadConnector<RpcMessage>(
          serving(
            `{ fail() { throw ${source}; } }`,
            `{ fail: (p) => p.length === 0 }`,
          ),
        );
        await using client = new Client<{ fail(): Promise<void> }>(
          new ConnectionSupervisor(threads.connector),
          { errors: new ErrorCodec([]), answers: { fail: isVoid } },
        );

        // Act
        const failure: unknown = await untilAborted(
          client.call('fail', []),
          t.signal,
        ).catch((error: unknown) => error);

        // Assert
        assert.ok(Error.isError(failure), String(failure));
        assert.equal(failure.message, 'stopped');
        assert.equal(Object.hasOwn(failure, 'cause'), false);
        assert.deepEqual(omittedFields(failure), ['cause']);
      }),
  );

  test('as its cause arrives whole, with a cause that lost only that field, and keeps the names when it crosses again', async (t) => {
    // Arrange
    await using threads = threadConnector<RpcMessage>(
      serving(
        `{
					fail() {
						const cause = Object.assign(new RangeError('busy'), { code: 'E_BUSY', retry: () => {} });
						throw Object.assign(new Error('the job stopped', { cause }), { code: 'E_JOB' });
					},
				}`,
        `{ fail: (p) => p.length === 0 }`,
      ),
    );
    const errors = new ErrorCodec([]);
    await using client = new Client<{ fail(): Promise<void> }>(
      new ConnectionSupervisor(threads.connector),
      { errors, answers: { fail: isVoid } },
    );

    // Act
    const failure: unknown = await untilAborted(
      client.call('fail', []),
      t.signal,
    ).catch((error: unknown) => error);
    const again: unknown = errors.decode(
      structuredClone(errors.encode(failure)),
    );

    // Assert
    for (const arrived of [failure, again]) {
      assert.ok(Error.isError(arrived), String(arrived));
      assert.equal(Reflect.get(arrived, 'code'), 'E_JOB');
      assert.deepEqual(omittedFields(arrived), []);
      const { cause } = arrived;
      assert.ok(cause instanceof RangeError, String(cause));
      assert.equal(cause.message, 'busy');
      assert.equal(Reflect.get(cause, 'code'), 'E_BUSY');
      assert.deepEqual(omittedFields(cause), ['retry']);
    }
  });

  test('is not left out of a thrown value that is no error: the caller gets RemoteSerializationError', async (t) => {
    // Arrange
    await using threads = threadConnector<RpcMessage>(
      serving(
        `{ fail() { throw { message: 'no error', retry: () => {} }; } }`,
        `{ fail: (p) => p.length === 0 }`,
      ),
    );
    await using client = new Client<{ fail(): Promise<void> }>(
      new ConnectionSupervisor(threads.connector),
      { errors: new ErrorCodec([]), answers: { fail: isVoid } },
    );

    // Act
    const failure: unknown = await untilAborted(
      client.call('fail', []),
      t.signal,
    ).catch((error: unknown) => error);

    // Assert
    assert.ok(failure instanceof RemoteSerializationError, String(failure));
    assert.ok(failure.cause instanceof DOMException, String(failure.cause));
    assert.equal(failure.cause.name, 'DataCloneError');
  });

  void test.each(
    [
      {
        channel: "'advanced' IPC channel, which refuses a SharedArrayBuffer",
        send: 'process.send.bind(process)',
        kept: 'attempts',
        omitted: 'shared',
      },
      {
        channel: 'IPC channel of JSON, which refuses a BigInt',
        send: sendAsJson,
        kept: 'shared',
        omitted: 'attempts',
      },
    ],
    ({ channel, send, kept, omitted }) =>
      test(`arrives without that field alone over an ${channel}`, async (t) => {
        // Arrange: the port of a thread would carry both fields.
        const admitted = Promise.withResolvers<ChildProcess>();
        await using _server = await startServer(
          `{
						fail() {
							throw Object.assign(new RangeError('the real message'), { code: 'E_API', attempts: 3n, shared: new SharedArrayBuffer(1) });
						},
					}`,
          `{ fail: (p) => p.length === 0 }`,
          { admit: admitted.resolve, signal: t.signal },
          send,
        );
        await using client = new Client<{ fail(): Promise<void> }>(
          new ConnectionSupervisor(
            new ChildProcessConnection(await admitted.promise, { tag }),
          ),
          { errors: new ErrorCodec([]), answers: { fail: isVoid } },
        );

        // Act
        const failure: unknown = await untilAborted(
          client.call('fail', []),
          t.signal,
        ).catch((error: unknown) => error);

        // Assert
        assert.ok(failure instanceof RangeError, String(failure));
        assert.equal(failure.message, 'the real message');
        assert.deepEqual(Object.keys(failure), ['code', kept]);
        assert.deepEqual(omittedFields(failure), [omitted]);
      }),
  );

  void test.each(
    [
      {
        of: 'an Error that loses a field on each',
        source: `Object.assign(new Error('stopped'), { shared: new SharedArrayBuffer(1), retry: () => {} })`,
        omitted: ['retry', 'shared'],
      },
      {
        of: 'a DOMException that loses its cause on the first',
        source: `new DOMException('stopped', { name: 'AbortError', cause: () => {} })`,
        omitted: ['cause'],
      },
    ],
    ({ of, source, omitted }) =>
      test(`crosses two channels as ${of}, and names what both left out`, async (t) => {
        // Arrange: a process that serves the method of its own thread. The thread's port refuses the function, and the IPC channel the SharedArrayBuffer.
        const admitted = Promise.withResolvers<ChildProcess>();
        const thread = serving(
          `{ fail() { throw ${source}; } }`,
          `{ fail: (p) => p.length === 0 }`,
        );
        await using _server = await startServer(
          `{
						async fail() {
							const { threadConnector } = await import(${JSON.stringify(threadsUrl.href)});
							const { connector } = threadConnector(${JSON.stringify(thread)});
							const client = new rpc.Client(new rpc.ConnectionSupervisor(connector), {
								errors: new rpc.ErrorCodec([]),
								answers: { fail: (answer) => answer === undefined },
							});
							await client.call('fail', []);
						},
					}`,
          `{ fail: (p) => p.length === 0 }`,
          { admit: admitted.resolve, signal: t.signal },
        );
        await using client = new Client<{ fail(): Promise<void> }>(
          new ConnectionSupervisor(
            new ChildProcessConnection(await admitted.promise, { tag }),
          ),
          { errors: new ErrorCodec([]), answers: { fail: isVoid } },
        );

        // Act
        const failure: unknown = await untilAborted(
          client.call('fail', []),
          t.signal,
        ).catch((error: unknown) => error);

        // Assert
        assert.ok(Error.isError(failure), String(failure));
        assert.equal(failure.message, 'stopped');
        assert.deepEqual(omittedFields(failure), omitted);
      }),
  );

  test('that Node would carry gives the caller RemoteSerializationError, with the first refusal as its cause', async (t) => {
    // Arrange: a channel that refuses every answer but the RemoteSerializationError.
    const admitted = Promise.withResolvers<ChildProcess>();
    await using _server = await startServer(
      `{ fail() { throw Object.assign(new Error('the real message'), { code: 'E_API' }); } }`,
      `{ fail: (p) => p.length === 0 }`,
      { admit: admitted.resolve, signal: t.signal },
      `((refusals) => (message, ...rest) => {
				if (message[${JSON.stringify(tag)}].error.name !== 'RemoteSerializationError') throw new Error('refusal ' + ++refusals);
				return process.send(message, ...rest);
			})(0)`,
    );
    await using client = new Client<{ fail(): Promise<void> }>(
      new ConnectionSupervisor(
        new ChildProcessConnection(await admitted.promise, { tag }),
      ),
      { errors: new ErrorCodec([]), answers: { fail: isVoid } },
    );

    // Act
    const failure: unknown = await untilAborted(
      client.call('fail', []),
      t.signal,
    ).catch((error: unknown) => error);

    // Assert
    assert.ok(failure instanceof RemoteSerializationError, String(failure));
    assert.ok(Error.isError(failure.cause), String(failure.cause));
    assert.equal(failure.cause.message, 'refusal 1');
  });
});

describe('An error with a value that the channel changes and does not refuse', () => {
  void test.each(
    [
      {
        channel: "an 'advanced' IPC channel, which gives a Response as {}",
        send: 'process.send.bind(process)',
        source: `new Response('busy')`,
        arrived: { code: 'E_API', value: {} },
      },
      {
        channel: 'an IPC channel of JSON, which drops a function',
        send: sendAsJson,
        source: '() => {}',
        arrived: { code: 'E_API' },
      },
    ],
    ({ channel, send, source, arrived }) =>
      test(`arrives as the channel gives it, and names no field, over ${channel}`, async (t) => {
        // Arrange
        const admitted = Promise.withResolvers<ChildProcess>();
        await using _server = await startServer(
          `{ fail() { throw Object.assign(new RangeError('the real message'), { code: 'E_API', value: ${source} }); } }`,
          `{ fail: (p) => p.length === 0 }`,
          { admit: admitted.resolve, signal: t.signal },
          send,
        );
        await using client = new Client<{ fail(): Promise<void> }>(
          new ConnectionSupervisor(
            new ChildProcessConnection(await admitted.promise, { tag }),
          ),
          { errors: new ErrorCodec([]), answers: { fail: isVoid } },
        );

        // Act
        const failure: unknown = await untilAborted(
          client.call('fail', []),
          t.signal,
        ).catch((error: unknown) => error);

        // Assert
        assert.ok(failure instanceof RangeError, String(failure));
        assert.equal(failure.message, 'the real message');
        assert.deepEqual(Object.fromEntries(Object.entries(failure)), arrived);
        assert.deepEqual(omittedFields(failure), []);
      }),
  );
});

describe('A value that JSON has no text for', () => {
  void test.each(
    [
      {
        of: 'the cause of an error, which is undefined',
        body: `throw new TypeError('m', { cause: undefined });`,
        reason: new TypeError('m', { cause: undefined }),
      },
      {
        of: 'the cause of an error, which is a function',
        body: `throw new TypeError('m', { cause: () => {} });`,
        reason: new TypeError('m', { cause: undefined }),
      },
      {
        of: 'undefined that the method throws',
        body: 'throw undefined;',
        reason: undefined,
      },
      {
        of: 'a function that the method throws',
        body: 'throw () => {};',
        reason: undefined,
      },
      {
        of: 'a symbol that the method throws',
        body: `throw Symbol('s');`,
        reason: undefined,
      },
      {
        of: 'undefined that a getter of the returned value throws',
        body: 'return { get x() { throw undefined; } };',
        reason: new RemoteSerializationError({ cause: undefined }),
      },
      {
        of: 'a function that a getter of the returned value throws',
        body: 'return { get x() { throw () => {}; } };',
        reason: new RemoteSerializationError({ cause: undefined }),
      },
      {
        of: 'a symbol that a getter of the returned value throws',
        body: `return { get x() { throw Symbol('s'); } };`,
        reason: new RemoteSerializationError({ cause: undefined }),
      },
    ],
    ({ of, body, reason }) =>
      test(`arrives as undefined over an IPC channel of JSON: ${of}`, async (t) => {
        // Arrange
        const admitted = Promise.withResolvers<ChildProcess>();
        await using _server = await startServer(
          `{ fail() { ${body} } }`,
          `{ fail: (p) => p.length === 0 }`,
          { admit: admitted.resolve, signal: t.signal },
          sendAsJson,
        );
        await using client = new Client<{ fail(): Promise<void> }>(
          new ConnectionSupervisor(
            new ChildProcessConnection(await admitted.promise, { tag }),
          ),
          { errors: new ErrorCodec([]), answers: { fail: isVoid } },
        );

        // Act
        const settled = await untilAborted(
          Promise.allSettled([client.call('fail', [])]),
          t.signal,
        );

        // Assert
        assert.deepEqual(settled, [{ status: 'rejected', reason }]);
      }),
  );
});

describe('An error that the codec cannot read whole', () => {
  void test.each(servingPeers, ({ channel, start }) =>
    test(`arrives without the field whose getter throws, and names it before the function that the channel refuses, over ${channel}`, async (t) => {
      // Arrange
      await using peer = await start(
        `{
					fail() {
						const error = Object.assign(new TypeError('the real message'), { retry: () => {}, code: 'E_API' });
						throw Object.defineProperty(error, 'boom', { enumerable: true, get() { throw new Error('the getter ran'); } });
					},
					ping() {},
				}`,
        failAndPing,
        t.signal,
      );
      await using client = connectClient(peer);

      // Act
      const failure: unknown = await untilAborted(
        client.call('fail', []),
        t.signal,
      ).catch((error: unknown) => error);

      // Assert
      assert.ok(failure instanceof TypeError, String(failure));
      assert.equal(failure.message, 'the real message');
      assert.deepEqual(Object.fromEntries(Object.entries(failure)), {
        code: 'E_API',
      });
      assert.deepEqual(omittedFields(failure), ['boom', 'retry']);
      await untilAborted(client.call('ping', []), t.signal);
    }),
  );

  void test.each(
    servingPeers.flatMap((peer) => [
      {
        ...peer,
        circle: 'an error that is its own cause',
        source: `const a = new TypeError('a'); a.cause = a; throw a;`,
        chain: [{ class: 'TypeError', message: 'a', omitted: ['cause'] }],
      },
      {
        ...peer,
        circle: 'two errors that cause each other',
        source: `const a = new TypeError('a'); a.cause = new RangeError('b', { cause: a }); throw a;`,
        chain: [
          { class: 'TypeError', message: 'a', omitted: [] },
          { class: 'RangeError', message: 'b', omitted: ['cause'] },
        ],
      },
      {
        ...peer,
        circle: 'an error and a DOMException that cause each other',
        source: `const a = new TypeError('a'); a.cause = new DOMException('b', { name: 'AbortError', cause: a }); throw a;`,
        chain: [
          { class: 'TypeError', message: 'a', omitted: [] },
          { class: 'DOMException', message: 'b', omitted: ['cause'] },
        ],
      },
    ]),
    ({ channel, start, circle, source, chain }) =>
      test(`arrives with its causes up to where the circle closes, and names the cause there, as ${circle} over ${channel}`, async (t) => {
        // Arrange
        await using peer = await start(
          `{ fail() { ${source} }, ping() {} }`,
          failAndPing,
          t.signal,
        );
        await using client = connectClient(peer);

        // Act
        const failure: unknown = await untilAborted(
          client.call('fail', []),
          t.signal,
        ).catch((error: unknown) => error);

        // Assert
        assert.deepEqual(
          errorChain(failure).map((error) => ({
            class: error.constructor.name,
            message: error.message,
            omitted: omittedFields(error),
          })),
          chain,
        );
        await untilAborted(client.call('ping', []), t.signal);
      }),
  );

  void test.each(
    servingPeers.flatMap((peer) => [
      {
        ...peer,
        text: 'an object',
        source: `Object.assign(new TypeError('m'), { message: { x: 1 } })`,
        arrived: { message: '[object Object]', omitted: [] },
      },
      {
        ...peer,
        text: 'a value whose toString throws, and the stack was read before',
        source: `((error) => (error.stack, Object.assign(error, { message: { toString() { throw new Error('no text'); } } })))(new TypeError('m'))`,
        arrived: { message: '', omitted: ['message'] },
      },
      {
        ...peer,
        // V8 writes the message into the stack at the first read of the stack, so that read throws too.
        text: 'a getter that throws, and nothing read the stack before',
        source: `Object.defineProperty(new TypeError('m'), 'message', { get() { throw new Error('no text'); } })`,
        arrived: { message: '', omitted: ['message', 'stack'] },
      },
    ]),
    ({ channel, start, text, source, arrived }) =>
      test(`arrives with "${arrived.message}" as its message when the message is ${text}, over ${channel}`, async (t) => {
        // Arrange
        await using peer = await start(
          `{ fail() { throw ${source}; }, ping() {} }`,
          failAndPing,
          t.signal,
        );
        await using client = connectClient(peer);

        // Act
        const failure: unknown = await untilAborted(
          client.call('fail', []),
          t.signal,
        ).catch((error: unknown) => error);

        // Assert
        assert.ok(failure instanceof TypeError, String(failure));
        assert.deepEqual(
          { message: failure.message, omitted: omittedFields(failure) },
          arrived,
        );
        await untilAborted(client.call('ping', []), t.signal);
      }),
  );

  void test.each(
    servingPeers.flatMap((peer) => [
      { ...peer, stack: 'a number', descriptor: '{ value: 42 }' },
      {
        ...peer,
        stack: 'a getter that throws',
        descriptor: `{ get() { throw new Error('no stack'); } }`,
      },
    ]),
    ({ channel, start, stack, descriptor }) =>
      test(`arrives with no stack, and names it, when the stack is ${stack}, over ${channel}`, async (t) => {
        // Arrange
        await using peer = await start(
          `{ fail() { throw Object.defineProperty(new TypeError('the real message'), 'stack', ${descriptor}); }, ping() {} }`,
          failAndPing,
          t.signal,
        );
        await using client = connectClient(peer);

        // Act
        const failure: unknown = await untilAborted(
          client.call('fail', []),
          t.signal,
        ).catch((error: unknown) => error);

        // Assert
        assert.ok(failure instanceof TypeError, String(failure));
        assert.deepEqual(
          {
            message: failure.message,
            stack: failure.stack,
            omitted: omittedFields(failure),
          },
          { message: 'the real message', stack: undefined, omitted: ['stack'] },
        );
        await untilAborted(client.call('ping', []), t.signal);
      }),
  );

  void test.each(
    servingPeers.flatMap((peer) => [
      { ...peer, className: 'a number', member: 'static name = 7;' },
      {
        ...peer,
        className: 'a getter that throws',
        member: `static get name() { throw new Error('no name'); }`,
      },
    ]),
    ({ channel, start, className, member }) =>
      test(`arrives by its own name when the name of its class is ${className}, over ${channel}`, async (t) => {
        // Arrange
        await using peer = await start(
          `{
						fail() {
							const Unnamed = class extends Error { ${member} };
							throw Object.assign(new Unnamed('the real message'), { name: 'JobError' });
						},
						ping() {},
					}`,
          failAndPing,
          t.signal,
        );
        await using client = connectClient(peer);

        // Act
        const failure: unknown = await untilAborted(
          client.call('fail', []),
          t.signal,
        ).catch((error: unknown) => error);

        // Assert
        assert.ok(failure instanceof ServerError, String(failure));
        assert.deepEqual(
          { name: failure.name, message: failure.message },
          { name: 'JobError', message: 'the real message' },
        );
        await untilAborted(client.call('ping', []), t.signal);
      }),
  );

  void test.each(servingPeers, ({ channel, start }) =>
    test(`arrives with the first 256 errors of a chain of 20,000, and the last of them names its cause, over ${channel}`, async (t) => {
      // Arrange
      await using peer = await start(
        `{
					fail() {
						let error = new Error('19999');
						for (let i = 19_998; i >= 0; i--) error = new Error(String(i), { cause: error });
						throw error;
					},
					ping() {},
				}`,
        failAndPing,
        t.signal,
      );
      await using client = connectClient(peer);

      // Act
      const failure: unknown = await untilAborted(
        client.call('fail', []),
        t.signal,
      ).catch((error: unknown) => error);

      // Assert
      const chain = errorChain(failure);
      assert.deepEqual(
        chain.map((error) => error.message),
        Array.from({ length: 256 }, (_, index) => String(index)),
      );
      assert.deepEqual(omittedFields(present(chain.at(0))), []);
      assert.deepEqual(omittedFields(present(chain.at(-1))), ['cause']);
      await untilAborted(client.call('ping', []), t.signal);
    }),
  );

  void test.each(servingPeers, ({ channel, start }) =>
    test(`arrives without a cause that is a getter, and names it, over ${channel}`, async (t) => {
      // Arrange: each read of the cause makes a new error with such a cause, so the chain has no end and no repeat.
      await using peer = await start(
        `{
					fail() {
						const endless = () => Object.defineProperty(new TypeError('the real message'), 'cause', { get: endless });
						throw endless();
					},
					ping() {},
				}`,
        failAndPing,
        t.signal,
      );
      await using client = connectClient(peer);

      // Act
      const failure: unknown = await untilAborted(
        client.call('fail', []),
        t.signal,
      ).catch((error: unknown) => error);

      // Assert
      assert.ok(failure instanceof TypeError, String(failure));
      assert.equal(failure.message, 'the real message');
      assert.equal(Object.hasOwn(failure, 'cause'), false);
      assert.deepEqual(omittedFields(failure), ['cause']);
      await untilAborted(client.call('ping', []), t.signal);
    }),
  );
});

/** A server of `failed`, which takes an error that its peer encoded, and the first one that came. */
function failureReceiver() {
  const errors = new ErrorCodec([]);
  const failure = Promise.withResolvers<unknown>();
  return {
    failure: failure.promise,
    server: new Server(
      {
        failed: (reason: EncodedReason) =>
          failure.resolve(errors.decode(reason)),
      },
      {
        methods: {
          failed: (params): params is [EncodedReason] =>
            params.length === 1 && isEncodedReason(params[0]),
        },
        errors,
      },
    ),
  };
}

describe('An error that a consumer encodes for its own notification with the serializer of its channel', () => {
  test("arrives over a thread's port with its class, message and code, and names the function that structuredClone refuses", async (t) => {
    // Arrange
    const { server, failure } = failureReceiver();
    await using thread = startThread(`
			const link = new rpc.ConnectionSupervisor(new rpc.ParentPortConnection(parentPort, { tag: ${JSON.stringify(tag)} }));
			const errors = new rpc.ErrorCodec([]);
			const client = new rpc.Client(link, { errors, answers: {} });
			const error = Object.assign(new TypeError('the real message'), { code: 'E_API', attempts: 3n, retry: () => {} });
			client.notify('failed', [errors.encode(error, structuredClone)]);
		`);

    // Act
    server.serve(
      new ConnectionSupervisor(new WorkerConnection(thread, { tag })),
    );
    const arrived = await untilAborted(failure, t.signal);

    // Assert
    assert.ok(arrived instanceof TypeError, String(arrived));
    assert.equal(arrived.message, 'the real message');
    assert.deepEqual(Object.fromEntries(Object.entries(arrived)), {
      code: 'E_API',
      attempts: 3n,
    });
    assert.deepEqual(omittedFields(arrived), ['retry']);
  });

  test('arrives over an IPC channel of JSON with its class, message and code, and names the BigInt that JSON.stringify refuses', async (t) => {
    // Arrange
    const { server, failure } = failureReceiver();

    // Act
    await using _asker = await startAsker(
      `
				const error = Object.assign(new TypeError('the real message'), { code: 'E_API', attempts: 3n });
				client.notify('failed', [new rpc.ErrorCodec([]).encode(error, JSON.stringify)]);
			`,
      `{}`,
      {
        admit: (child) =>
          server.serve(
            new ConnectionSupervisor(
              new ChildProcessConnection(child, { tag }),
            ),
          ),
        signal: t.signal,
      },
      sendAsJson,
    );
    const arrived = await untilAborted(failure, t.signal);

    // Assert
    assert.ok(arrived instanceof TypeError, String(arrived));
    assert.equal(arrived.message, 'the real message');
    assert.deepEqual(Object.fromEntries(Object.entries(arrived)), {
      code: 'E_API',
    });
    assert.deepEqual(omittedFields(arrived), ['attempts']);
  });

  void test.each(
    [
      {
        does: 'throws',
        toJSON: `() => { throw new Error('the toJSON ran'); }`,
      },
      { does: 'returns text', toJSON: `() => 'text'` },
    ],
    ({ does, toJSON }) =>
      test(`arrives over an IPC channel of JSON without its own toJSON that ${does}, and names it`, async (t) => {
        // Arrange
        const { server, failure } = failureReceiver();

        // Act
        await using _asker = await startAsker(
          `
				const error = Object.assign(new TypeError('the real message'), { code: 'E_API', toJSON: ${toJSON} });
				client.notify('failed', [new rpc.ErrorCodec([]).encode(error, JSON.stringify)]);
			`,
          `{}`,
          {
            admit: (child) =>
              server.serve(
                new ConnectionSupervisor(
                  new ChildProcessConnection(child, { tag }),
                ),
              ),
            signal: t.signal,
          },
          sendAsJson,
        );
        const arrived = await untilAborted(failure, t.signal);

        // Assert
        assert.ok(arrived instanceof TypeError, String(arrived));
        assert.equal(arrived.message, 'the real message');
        assert.deepEqual(Object.fromEntries(Object.entries(arrived)), {
          code: 'E_API',
        });
        assert.deepEqual(omittedFields(arrived), ['toJSON']);
      }),
  );
});

/** An object whose every read throws. */
const unreadable = () =>
  new Proxy(
    {},
    {
      get() {
        throw new Error('no read');
      },
    },
  );

describe('What encode gives', () => {
  void test.each(
    [
      {
        of: 'an error whose prototype throws at each read',
        make: (): unknown =>
          Object.setPrototypeOf(new Error('m'), unreadable()),
      },
      {
        of: 'an error with no prototype',
        make: (): unknown => Object.setPrototypeOf(new Error('m'), null),
      },
      {
        of: 'an error whose message is a symbol',
        make: (): unknown =>
          Object.assign(new Error('m'), { message: Symbol('s') }),
      },
      {
        of: 'an error with a field whose own getter throws',
        make: (): unknown =>
          Object.assign(new Error('m'), { response: unreadable() }),
      },
      {
        of: 'a DOMException whose name, message and stack throw',
        make: (): unknown =>
          Object.setPrototypeOf(
            Object.defineProperty(new DOMException('m'), 'stack', {
              get() {
                throw new Error('no stack');
              },
            }),
            unreadable(),
          ),
      },
      {
        of: 'a DOMException whose cause is a function',
        make: (): unknown =>
          new DOMException('m', { name: 'AbortError', cause: () => {} }),
      },
    ].flatMap((shape) =>
      [
        { by: 'no serializer', serializer: undefined },
        { by: 'structuredClone', serializer: structuredClone },
        { by: 'v8.serialize', serializer: serialize },
        { by: 'JSON.stringify', serializer: JSON.stringify },
      ].map((channel) => ({ ...shape, ...channel })),
    ),
    ({ of, make, by, serializer }) =>
      test(`is an encoded reason that its serializer takes, for ${of} with ${by}`, () => {
        // Arrange
        const thrown: unknown = make();

        // Act
        const encoded = new ErrorCodec([]).encode(thrown, serializer);

        // Assert: a serializer that refuses the encoded error throws here.
        serializer?.(encoded);
        assert.equal('value' in encoded, false, 'It must cross as an error');
        assert.equal(isEncodedReason(encoded), true);
      }),
  );

  test('has the name Error for an error whose own name and class name are empty', () => {
    // Arrange
    const unnamed = Object.assign(new (class extends Error {})('m'), {
      name: '',
    });

    // Act
    const encoded = new ErrorCodec([]).encode(unnamed);

    // Assert
    assert.ok('fields' in encoded);
    assert.equal(encoded.name, 'Error');
  });

  test('reads each field once, also with a serializer', () => {
    // Arrange: a request id that counts its reads.
    let reads = 0;
    const error = Object.defineProperty(new Error('m'), 'request', {
      get: () => ++reads,
    });

    // Act
    const encoded = new ErrorCodec([]).encode(error, structuredClone);

    // Assert
    assert.ok('fields' in encoded);
    assert.deepEqual(encoded.fields, { request: 1 });
    assert.equal(reads, 1);
  });
});

describe('A received reason', () => {
  void test.each(
    [
      { of: 'an array', reason: [] },
      { of: 'a Map', reason: new Map() },
      { of: 'an error that nobody encoded', reason: new Error('m') },
    ],
    ({ of, reason }) =>
      test(`is refused as ${of}, which has no keys and is not what JSON leaves of undefined`, () => {
        // Act
        const accepted = isEncodedReason(reason);

        // Assert
        assert.equal(accepted, false);
      }),
  );

  void test.each(
    [
      {
        envelope: 'a DOMException with a name that is no string',
        domException: { name: 20, message: 'stopped', stack: undefined },
      },
      {
        envelope: 'a DOMException with a message that is no string',
        domException: { name: 'AbortError', message: null, stack: undefined },
      },
      {
        envelope: 'a DOMException with a stack that is a number',
        domException: { name: 'AbortError', message: 'stopped', stack: 1 },
      },
      {
        envelope: 'a DOMException with a cause of no encoded shape',
        domException: {
          name: 'AbortError',
          message: 'stopped',
          stack: undefined,
          cause: { name: 'TypeError' },
        },
      },
    ],
    ({ envelope, domException }) =>
      test(`is refused as ${envelope}`, () => {
        // Act
        const accepted = isEncodedReason({ domException });

        // Assert
        assert.equal(accepted, false);
      }),
  );

  void test.each(
    [
      {
        of: 'an error',
        reason: {
          name: 'Error',
          message: 'stopped',
          stack: undefined,
          fields: {},
        },
        wrap: (reason: object) => reason,
      },
      {
        of: 'a DOMException',
        reason: { name: 'AbortError', message: 'stopped', stack: undefined },
        wrap: (domException: object) => ({ domException }),
      },
    ],
    ({ of, reason, wrap }) =>
      test(`is accepted as ${of} whose omitted fields are names, and refused when they are not`, () => {
        // Act and Assert
        assert.equal(
          isEncodedReason(wrap({ ...reason, omitted: ['a'] })),
          true,
        );
        assert.equal(isEncodedReason(wrap({ ...reason, omitted: [1] })), false);
        assert.equal(isEncodedReason(wrap({ ...reason, omitted: 'a' })), false);
      }),
  );

  test('is accepted as a DOMException with a stack and an encoded cause', () => {
    // Act
    const accepted = isEncodedReason({
      domException: {
        name: 'AbortError',
        message: 'stopped',
        stack: 'AbortError: stopped',
        cause: { value: 'a string' },
      },
    });

    // Assert
    assert.equal(accepted, true);
  });

  void test.each(
    [
      { member: 'value', other: { value: 'a string' } },
      { member: 'value that is undefined', other: { value: undefined } },
      {
        member: 'domException',
        other: {
          domException: {
            name: 'AbortError',
            message: 'stopped',
            stack: undefined,
          },
        },
      },
    ],
    ({ member, other }) =>
      test(`with the members of an error and a member ${member} is that error`, () => {
        // Arrange
        const received = {
          name: 'TypeError',
          message: 'the real message',
          stack: undefined,
          fields: { code: 'E_API' },
          ...other,
        };

        // Act
        const accepted = isEncodedReason(received);
        const decoded: unknown = new ErrorCodec([]).decode(received);

        // Assert
        assert.equal(accepted, true);
        assert.ok(decoded instanceof TypeError, String(decoded));
        assert.equal(decoded.message, 'the real message');
        assert.deepEqual(Object.fromEntries(Object.entries(decoded)), {
          code: 'E_API',
        });
      }),
  );

  test('with the members of a DOMException and a member value is that DOMException', () => {
    // Arrange
    const received = {
      domException: {
        name: 'AbortError',
        message: 'stopped',
        stack: undefined,
      },
      value: 'a string',
    };

    // Act
    const accepted = isEncodedReason(received);
    const decoded: unknown = new ErrorCodec([]).decode(received);

    // Assert
    assert.equal(accepted, true);
    assert.ok(decoded instanceof DOMException, String(decoded));
    assert.equal(decoded.name, 'AbortError');
  });

  void test.each(
    [
      {
        of: 'an error with a message that is no string',
        reason: { name: 'TypeError', message: 1, fields: {} },
      },
      {
        of: 'an error with fields that are text',
        reason: { name: 'TypeError', message: 'm', fields: 'code' },
      },
      {
        of: 'a DOMException with a name that is no string',
        reason: { domException: { name: 20, message: 'stopped' } },
      },
      {
        of: 'an error with a wrong message and a good DOMException',
        reason: {
          name: 'TypeError',
          message: 1,
          fields: {},
          domException: { name: 'AbortError', message: 'stopped' },
        },
      },
    ],
    ({ of, reason }) =>
      test(`is refused as ${of}, also when it has a member value`, () => {
        // Act
        const accepted = isEncodedReason({ ...reason, value: 'a string' });

        // Assert
        assert.equal(accepted, false);
      }),
  );

  test('is refused as an error with fields that are text, also when it inherits them', () => {
    // Arrange
    const received: unknown = Object.assign(Object.create({ fields: 'code' }), {
      name: 'TypeError',
      message: 'm',
      value: 'a string',
    });

    // Act
    const accepted = isEncodedReason(received);

    // Assert
    assert.equal(accepted, false);
  });

  void test.each(
    [
      {
        like: 'an encoded error',
        value: { name: 'TypeError', message: 'm', fields: {} },
      },
      {
        like: 'an encoded DOMException',
        value: { domException: { name: 'AbortError', message: 'stopped' } },
      },
      { like: 'an encoded value', value: { value: 'a string' } },
    ],
    ({ like, value }) =>
      test(`of a thrown value that looks like ${like} is that value, because it crosses inside the member value`, () => {
        // Arrange
        const errors = new ErrorCodec([]);
        const received = structuredClone(errors.encode(value));

        // Act
        const accepted = isEncodedReason(received);
        const decoded = errors.decode(received);

        // Assert
        assert.equal(accepted, true);
        assert.deepEqual(decoded, value);
      }),
  );
});

describe('What decode gives', () => {
  test('is typed as an Error for an encoded error', () => {
    // Arrange
    const encoded = {
      name: 'JobError',
      message: 'the real message',
      stack: undefined,
      fields: {},
    };

    // Act: this line compiles only when decode gives an Error.
    const decoded: Error = new ErrorCodec([]).decode(encoded);

    // Assert
    assert.ok(decoded instanceof ServerError, String(decoded));
    assert.equal(decoded.message, 'the real message');
  });

  test('is typed as unknown for an encoded reason, which can be a plain value', () => {
    // Arrange
    const errors = new ErrorCodec([]);
    const encoded = errors.encode('a string');

    // Act
    // @ts-expect-error TS2322: a thrown value can be no error
    const decoded: Error = errors.decode(encoded);

    // Assert
    assert.equal(decoded, 'a string');
  });

  test('has the name RemoteSerializationError, and no name of its own, for a record of that class whose fields have no name', () => {
    // Arrange
    const encoded = {
      name: 'RemoteSerializationError',
      message: 'the real message',
      stack: undefined,
      fields: {},
    };

    // Act
    const decoded = new ErrorCodec([]).decode(encoded);

    // Assert
    assert.ok(decoded instanceof RemoteSerializationError, String(decoded));
    assert.equal(decoded.name, 'RemoteSerializationError');
    assert.equal(Object.hasOwn(decoded, 'name'), false);
  });

  test('has no field that a RemoteSerializationError did not have, and its name, after a round trip', () => {
    // Arrange
    const errors = new ErrorCodec([]);
    const thrown = new RemoteSerializationError();

    // Act
    const decoded: unknown = errors.decode(
      structuredClone(errors.encode(thrown)),
    );

    // Assert
    assert.ok(decoded instanceof RemoteSerializationError, String(decoded));
    assert.equal(decoded.name, 'RemoteSerializationError');
    assert.deepEqual(Object.keys(decoded), []);
    assert.deepEqual(Object.keys(RemoteSerializationError.prototype), []);
    assert.equal(JSON.stringify(decoded), '{}');
  });

  test('has the name that the constructor of a listed subclass of RemoteSerializationError set', () => {
    // Arrange
    class RefusedPageError extends RemoteSerializationError {
      constructor() {
        super();
        this.name = 'RefusedPageError';
      }
    }
    const errors = new ErrorCodec([RefusedPageError]);

    // Act
    const decoded: unknown = errors.decode(
      structuredClone(errors.encode(new RefusedPageError())),
    );

    // Assert
    assert.ok(decoded instanceof RefusedPageError, String(decoded));
    assert.equal(decoded.name, 'RefusedPageError');
  });

  test('has the name that the constructor of a listed class set, also when it is not the name of the class', () => {
    // Arrange
    class DatabaseError extends Error {
      constructor(message: string) {
        super(message);
        this.name = 'ERR_DATABASE';
      }
    }
    const errors = new ErrorCodec([DatabaseError]);

    // Act
    const decoded: unknown = errors.decode(
      structuredClone(errors.encode(new DatabaseError('no such table: jobs'))),
    );

    // Assert
    assert.ok(decoded instanceof DatabaseError, String(decoded));
    assert.equal(decoded.name, 'ERR_DATABASE');
  });

  test('has the name Error, and no name of its own, for an error of a listed class that sets no name', () => {
    // Arrange
    class QuotaError extends Error {}
    const errors = new ErrorCodec([QuotaError]);

    // Act
    const decoded: unknown = errors.decode(
      structuredClone(errors.encode(new QuotaError('over the quota'))),
    );

    // Assert
    assert.ok(decoded instanceof QuotaError, String(decoded));
    assert.equal(decoded.name, 'Error');
    assert.equal(Object.hasOwn(decoded, 'name'), false);
  });
});

describe('A codec', () => {
  test('refuses a class that does not extend Error, which TypeScript takes for an error class by its members', () => {
    // Arrange
    class Lookalike {
      name = 'Lookalike';
      message = '';
    }

    // Act and Assert
    assert.throws(() => new ErrorCodec([Lookalike]), {
      name: 'TypeError',
      message:
        'The class "Lookalike" does not extend the Error of this realm: the codec rebuilds errors only.',
    });
  });

  test('refuses two classes of one name, because the name is what crosses', () => {
    // Arrange: two classes named DatabaseError, and one that takes a native class's name.
    const named = () => class DatabaseError extends Error {};
    class TypeError extends Error {}

    // Act and Assert
    assert.throws(() => new ErrorCodec([named(), named()]), RangeError);
    assert.throws(() => new ErrorCodec([TypeError]), RangeError);
  });
});
