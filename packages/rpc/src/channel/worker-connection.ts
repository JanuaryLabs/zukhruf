import { errorMonitor } from 'node:events';
import type { Worker } from 'node:worker_threads';

import { ConnectionClosedError } from '../connection/connection-closed-error.ts';
import type { ChannelOptions } from './envelope.ts';
import { SharedChannelConnection } from './shared-channel-connection.ts';

/**
 * The starting thread's end of the message port to one worker thread.
 * `Worker` emits `exit` however the thread stops, so a terminated or crashed
 * thread is always noticed. The loss names why, as Piscina rejects the tasks
 * of a lost worker (rpc ADR 0007): the error that nothing in the thread
 * caught, which `Worker` emits before `exit`, or else an `Error` that names
 * the exit code.
 */
export class WorkerConnection<
  Outgoing,
> extends SharedChannelConnection<Outgoing> {
  readonly #worker: Worker;

  constructor(worker: Worker, options: ChannelOptions) {
    super(
      worker,
      [
        // `errorMonitor` hears the error without handling it, so the error
        // still reaches the host's own listener, or ends the host without one.
        { name: errorMonitor, reason: (error) => error },
        {
          name: 'exit',
          reason: (exitCode) =>
            new Error(
              `The worker thread exited with code ${String(exitCode)}.`,
            ),
        },
      ],
      options,
    );
    this.#worker = worker;
    this.listen();
  }

  /** `postMessage` throws a `DataCloneError` for a value that it cannot clone, and sends nothing. */
  protected deliver(envelope: Record<string, unknown>): Promise<void> {
    // A stopped worker drops messages without an error; its thread id is -1 from then on.
    if (this.#worker.threadId === -1) {
      return Promise.reject(
        new ConnectionClosedError({
          cause: new Error('The worker thread has exited.'),
        }),
      );
    }
    this.#worker.postMessage(envelope);
    return Promise.resolve();
  }

  /** The running worker already keeps its starting thread alive. */
  ref() {}

  unref() {}
}
