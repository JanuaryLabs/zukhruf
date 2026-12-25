import { Writable } from 'node:stream';

type Callback = (error?: Error | null) => void;

/**
 * The stdout or stderr of a server session. A write waits for the stream of
 * the command's channel, and then until the client takes it. ssh2 1.17.0 keeps
 * the callback of a write that waits for window (Channel.js:67-80, :186-194)
 * and calls it only at a window adjust (server.js:781-794), so the output
 * fails that write itself when the channel closes.
 */
export class SessionOutput extends Writable {
  readonly #waiting = new Set<Callback>();
  #send: (chunk: Buffer, callback: Callback) => void;

  constructor(target: () => Promise<Writable>) {
    super();
    this.#send = (chunk, callback) => {
      this.#waiting.add(callback);
      const settle: Callback = (error) => {
        if (this.#waiting.delete(callback)) callback(error);
      };
      target()
        .then((stream) => {
          // The channel can close before this turn. ssh2 has then ended its
          // stderr, and a write to it emits an error that nothing listens for.
          if (this.#waiting.has(callback)) stream.write(chunk, settle);
        })
        .catch(settle);
    };
  }

  /** The channel closed, or its connection ended: a write that the client did not take fails, and so does each later one. An output with no such write can still end. */
  channelClosed(): void {
    const closed = new Error('ssh: the channel is closed');
    this.#send = (_chunk, callback) => callback(closed);
    this.#fail(closed);
  }

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: Callback,
  ): void {
    this.#send(chunk, callback);
  }

  // Node fails the writes in its buffer at a destroy, but only after _write
  // called back for the one before them, as in ChannelStream.
  override _destroy(error: Error | null, callback: Callback): void {
    // Node does not export its ERR_STREAM_DESTROYED: a write to a destroyed
    // stream gives it, on the next tick.
    if (error === null) {
      new Writable().destroy().write('', (destroyed) => this.#fail(destroyed));
    } else this.#fail(error);
    callback(error);
  }

  // The callbacks run on the next tick, so that no code of the host runs inside
  // the close of the channel, where ssh2 catches what it throws, or inside
  // destroy().
  #fail(cause: Error | null | undefined): void {
    const failed = [...this.#waiting];
    this.#waiting.clear();
    process.nextTick(() => {
      for (const callback of failed) callback(cause);
    });
  }
}
