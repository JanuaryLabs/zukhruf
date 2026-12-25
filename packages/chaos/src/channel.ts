import { Latch } from '@zukhruf/async';

/**
 * What a channel carries: a chunk, or how its stream ended. An `end` ends
 * this stream only; a `close` ends it and then the connection (Toxiproxy's
 * `stub.Close()`).
 */
export type Item =
  | {
      readonly kind: 'chunk';
      readonly chunk: Buffer;
      /** Resolves the send of the chunk. */
      readonly taken: () => void;
    }
  | { readonly kind: 'end' }
  | { readonly kind: 'close' }
  | { readonly kind: 'error'; readonly error: unknown };

type Reader = (item: Item | undefined) => void;

/**
 * A queue between two stages of one stream. A send resolves when a reader
 * takes its chunk, so a stage that stops taking stops the stage before it,
 * and at last the read of the socket (Go's unbuffered channel, as Toxiproxy's
 * stubs). The end, the close and the error stay in the queue when a reader
 * sees them, so a stage that its removal stops before it gave them on leaves
 * them for the stage after it.
 */
export class Channel {
  readonly #items: Item[] = [];
  readonly #readers: Reader[] = [];

  /** Rejects once the stream has ended, as Toxiproxy's `stub.WriteOutput` fails with "output already closed". */
  send(chunk: Buffer): Promise<void> {
    if (this.#ended)
      return Promise.reject(new Error('the stream has ended or closed'));
    const taken = new Latch();
    this.#put({ kind: 'chunk', chunk, taken: () => taken.open() });
    return taken.wait();
  }

  /** `end`, `close` and `fail` end the stream once; a later one does nothing, as Toxiproxy's `stub.Close()` checks `Closed()`. */
  end(): void {
    if (!this.#ended) this.#put({ kind: 'end' });
  }

  close(): void {
    if (!this.#ended) this.#put({ kind: 'close' });
  }

  fail(error: unknown): void {
    if (!this.#ended) this.#put({ kind: 'error', error });
  }

  /** Ends the stream and lets go of each chunk that waits, so its send resolves and a later one rejects. */
  discard(): void {
    this.end();
    for (const item of this.#items.splice(0)) {
      if (item.kind === 'chunk') item.taken();
      else this.#items.push(item);
    }
  }

  /** The stream ended with a close. */
  get closed(): boolean {
    return this.#items.some((item) => item.kind === 'close');
  }

  /** The end, the close and the error stay in the queue, so the queue tells whether the stream has ended. */
  get #ended(): boolean {
    return this.#items.some((item) => item.kind !== 'chunk');
  }

  /** The next item, or `undefined` when `signal` aborts first. */
  take(): Promise<Item>;
  take(signal: AbortSignal): Promise<Item | undefined>;
  take(signal?: AbortSignal): Promise<Item | undefined> {
    if (signal?.aborted) return Promise.resolve(undefined);
    const item = this.#next();
    if (item !== undefined) return Promise.resolve(item);
    const { promise, resolve } = Promise.withResolvers<Item | undefined>();
    const onAbort = () => {
      this.#readers.splice(this.#readers.indexOf(reader), 1);
      resolve(undefined);
    };
    const reader: Reader = (next) => {
      signal?.removeEventListener('abort', onAbort);
      resolve(next);
    };
    this.#readers.push(reader);
    signal?.addEventListener('abort', onAbort, { once: true });
    return promise;
  }

  /** Moves each item that waits here to `other`, in order. */
  moveTo(other: Channel): void {
    for (const item of this.#items.splice(0)) other.#put(item);
  }

  #put(item: Item): void {
    this.#items.push(item);
    this.#readers.shift()?.(this.#next());
  }

  /** The first item, when there is one. Takes a chunk off the queue; leaves the end, the close and the error. */
  #next(): Item | undefined {
    const [item] = this.#items;
    if (item?.kind === 'chunk') {
      this.#items.shift();
      item.taken();
    }
    return item;
  }
}
