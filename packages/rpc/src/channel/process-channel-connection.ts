import { ConnectionClosedError } from '../connection/connection-closed-error.ts';
import type { ChannelOptions } from './envelope.ts';
import { SharedChannelConnection } from './shared-channel-connection.ts';

/** `process.send`, bound to `process`: a process that was started with an IPC channel has it. */
type ProcessSend = NonNullable<NodeJS.Process['send']>;

/**
 * The child's end of the IPC channel to its parent. Node counts `message` and
 * `disconnect` listeners to decide whether the channel keeps the process alive,
 * so this adapter listens only while referenced. That leaves the application's
 * own listeners in charge of the process lifetime. Messages that arrive while
 * not listening are buffered by Node and delivered on the next `ref`. The
 * loss names no reason: `disconnect` tells none (rpc ADR 0007).
 */
export class ProcessChannelConnection<
  Outgoing,
> extends SharedChannelConnection<Outgoing> {
  readonly #send: ProcessSend;

  constructor(send: ProcessSend, options: ChannelOptions) {
    super(process, [{ name: 'disconnect', reason: () => undefined }], options);
    this.#send = send;
  }

  /**
   * `process.send` serializes at once: a value that the channel cannot carry
   * throws here, and nothing is sent. A write after the channel closed
   * reports its error through the callback.
   */
  protected deliver(envelope: Record<string, unknown>): Promise<void> {
    const { promise, resolve, reject }: PromiseWithResolvers<void> =
      Promise.withResolvers();
    this.#send(envelope, undefined, undefined, (error) => {
      if (error) reject(new ConnectionClosedError({ cause: error }));
      else resolve();
    });
    return promise;
  }

  /** Removes the listeners before it adds them, so a second `ref` does not listen twice. */
  ref() {
    this.stopListening();
    this.listen();
  }

  unref() {
    this.stopListening();
  }
}
