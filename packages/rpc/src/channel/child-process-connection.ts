import type { ChildProcess } from 'node:child_process';

import { ConnectionClosedError } from '../connection/connection-closed-error.ts';
import type { ChannelOptions } from './envelope.ts';
import { SharedChannelConnection } from './shared-channel-connection.ts';

/**
 * The parent's end of the IPC channel to one child. The kernel closes the
 * channel when the child dies, so `disconnect` reports even a SIGKILL. The
 * loss names no reason: the channel closes before the child's exit is known,
 * and a child that only disconnects goes on running, so the child's own
 * `exit` tells how it ended (rpc ADR 0007).
 */
export class ChildProcessConnection<
  Outgoing,
> extends SharedChannelConnection<Outgoing> {
  readonly #child: ChildProcess;

  constructor(child: ChildProcess, options: ChannelOptions) {
    super(child, [{ name: 'disconnect', reason: () => undefined }], options);
    this.#child = child;
    this.listen();
  }

  /**
   * `child.send` serializes at once: a value that the channel cannot carry
   * throws here, and nothing is sent. A write that fails, to a child that
   * died (EPIPE) or after the channel closed (ERR_IPC_CHANNEL_CLOSED),
   * reports its error through the callback.
   */
  protected deliver(envelope: Record<string, unknown>): Promise<void> {
    const { promise, resolve, reject }: PromiseWithResolvers<void> =
      Promise.withResolvers();
    this.#child.send(envelope, (error) => {
      if (error) reject(new ConnectionClosedError({ cause: error }));
      else resolve();
    });
    return promise;
  }

  /** The running child already keeps the parent alive. */
  ref() {}

  unref() {}
}
