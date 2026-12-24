import type { ChildProcess } from 'node:child_process';
import { on } from 'node:events';
import { Worker } from 'node:worker_threads';

import { untilAborted } from '@zukhruf/async';
import {
  NodeCommand,
  type NodeProcess,
  type NodeStartOptions,
} from '@zukhruf/process';

import type { RpcMessage } from '../call/rpc-message.ts';
import { ChildProcessConnection } from '../channel/child-process-connection.ts';
import { WorkerConnection } from '../channel/worker-connection.ts';
import type { Connection } from '../connection/connection.ts';

const rpcUrl = new URL('../index.ts', import.meta.url);

/** The tag of every connection of the tests. */
export const tag = '@test';

/**
 * Worker source that runs `body` with `parentPort` and the package as `rpc`
 * in scope. Only dynamic imports, because an eval worker is CommonJS or ESM
 * depending on the process that starts it.
 */
function threadSource(body: string) {
  return `
	(async () => {
		const { parentPort } = await import('node:worker_threads');
		const rpc = await import(${JSON.stringify(rpcUrl.href)});
		${body}
	})();
`;
}

/**
 * Source, for a thread, that serves `target` on the port to its parent with
 * the checks `methods` and the error classes `classes`. The supervisor of the
 * port is `link`, for the source that follows.
 */
export function serving(target: string, methods: string, classes = '[]') {
  return `
		const connection = new rpc.ParentPortConnection(parentPort, { tag: ${JSON.stringify(tag)} });
		const link = new rpc.ConnectionSupervisor(connection);
		new rpc.Server(${target}, { methods: ${methods}, errors: new rpc.ErrorCodec(${classes}) }).serve(link);
	`;
}

/** A thread of the tests; Node's Worker terminates it at the dispose if it still runs. */
export interface Thread extends Worker {
  /** Every message of the thread from the tick of its start, in order; done at its exit. */
  readonly messages: AsyncIterator<unknown[]>;
}

/** A thread of `body`. */
export function startThread(body: string): Thread {
  const worker = new Worker(threadSource(body), { eval: true });
  return Object.assign(worker, {
    // Before any await: a thread that exits hands its last messages over in one go, before 'exit'.
    messages: on(worker, 'message', { close: ['exit'] }),
  });
}

/**
 * A connector that starts a new thread of `body` for each connect, as a host
 * that restarts its engine does, and the threads it started. A connect after
 * `limit` threads waits until it is aborted.
 */
export function threadConnector<Outgoing>(body: string, limit = Infinity) {
  const threads: Thread[] = [];
  return {
    threads,
    connector: {
      connect(signal: AbortSignal): Promise<Connection<Outgoing>> {
        signal.throwIfAborted();
        if (threads.length >= limit) {
          return untilAborted(new Promise<never>(() => {}), signal);
        }
        const thread = startThread(body);
        threads.push(thread);
        return Promise.resolve(new WorkerConnection<Outgoing>(thread, { tag }));
      },
    },
    async [Symbol.asyncDispose]() {
      await Promise.all(threads.map((thread) => thread[Symbol.asyncDispose]()));
    },
  };
}

/**
 * The next unread message of `thread` that is the thread's own: an object
 * outside the envelope of the tests. Rejects when the thread exited first.
 */
export async function report(
  thread: Thread,
  signal: AbortSignal,
): Promise<object> {
  for (;;) {
    const next = await untilAborted(thread.messages.next(), signal);
    if (next.done) throw new Error('The thread exited before it reported.');
    const [message] = next.value;
    if (typeof message === 'object' && message !== null && !(tag in message))
      return message;
  }
}

/**
 * A child process that serves `target` on the IPC channel to this process,
 * with the checks `methods`. Its messages go out through `send`.
 */
export function startServer(
  target: string,
  methods: string,
  options: NodeStartOptions,
  send = 'process.send.bind(process)',
): Promise<NodeProcess> {
  return new NodeCommand(
    `
		import * as rpc from ${JSON.stringify(rpcUrl.href)};
		const channel = new rpc.ProcessChannelConnection(${send}, { tag: ${JSON.stringify(tag)} });
		new rpc.Server(${target}, { methods: ${methods}, errors: new rpc.ErrorCodec([]) }).serve(new rpc.ConnectionSupervisor(channel));
	`,
    { name: 'server', env: process.env, clock: globalThis },
  ).start(options);
}

/** A peer that serves this process, and this end of the connection to it. */
export interface ServingPeer extends AsyncDisposable {
  connection: Connection<RpcMessage>;
}

/** The two kinds of peer that serve `target` to this process with the checks `methods`: a thread and a child process. */
export const servingPeers: readonly {
  channel: string;
  start: (
    target: string,
    methods: string,
    signal: AbortSignal,
  ) => Promise<ServingPeer>;
}[] = [
  {
    channel: "a thread's port",
    async start(target, methods) {
      const thread = startThread(serving(target, methods));
      return {
        connection: new WorkerConnection(thread, { tag }),
        [Symbol.asyncDispose]: () => thread[Symbol.asyncDispose](),
      };
    },
  },
  {
    channel: "an 'advanced' IPC channel",
    async start(target, methods, signal) {
      const admitted = Promise.withResolvers<ChildProcess>();
      const server = await startServer(target, methods, {
        admit: admitted.resolve,
        signal,
      });
      return {
        connection: new ChildProcessConnection(await admitted.promise, { tag }),
        [Symbol.asyncDispose]: () => server[Symbol.asyncDispose](),
      };
    },
  },
];

/**
 * A child process that runs `body` with `client` in scope: a `Client` over
 * the IPC channel to this process, whose answers `answers` checks. Its
 * messages go out through `send`.
 */
export function startAsker(
  body: string,
  answers: string,
  options: NodeStartOptions,
  send = 'process.send.bind(process)',
): Promise<NodeProcess> {
  return new NodeCommand(
    `
		import * as rpc from ${JSON.stringify(rpcUrl.href)};
		const channel = new rpc.ProcessChannelConnection(${send}, { tag: ${JSON.stringify(tag)} });
		const client = new rpc.Client(new rpc.ConnectionSupervisor(channel), {
			errors: new rpc.ErrorCodec([]),
			answers: ${answers},
		});
		${body}
	`,
    { name: 'asker', env: process.env, clock: globalThis },
  ).start(options);
}
