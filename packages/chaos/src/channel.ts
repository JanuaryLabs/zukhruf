/** What a channel carries: a chunk, or how its stream ended. */
export type Item =
  | {
      readonly kind: 'chunk';
      readonly chunk: Buffer;
      /** Resolves the send of the chunk. */
      readonly taken: () => void;
    }
  | { readonly kind: 'end' }
  | { readonly kind: 'error'; readonly error: unknown };

type Reader = (item: Item | undefined) => void;

/**
 * A queue between two stages of one stream. A send resolves when a reader
 * takes its chunk, so a stage that stops taking stops the stage before it,
 * and at last the read of the socket (Go's unbuffered channel, as Toxiproxy's
 * stubs). The end and the error stay in the queue when a reader sees them, so
 * a stage that its removal stops before it gave them on leaves them for the
 * stage after it.
 */
export class Channel {
  readonly #items: Item[] = [];
  readonly #readers: Reader[] = [];

  send(chunk: Buffer): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#put({ kind: 'chunk', chunk, taken: resolve });
    return promise;
  }

  end(): void {
    this.#put({ kind: 'end' });
  }

  fail(error: unknown): void {
    this.#put({ kind: 'error', error });
  }

  /** The next item, or `undefined` when `signal` aborts first. */
  take(): Promise<Item>;
  take(signal: AbortSignal): Promise<Item | undefined>;
  take(signal?: AbortSignal): Promise<Item | undefined> {
    if (signal?.aborted) return Promise.resolve(undefined);
    const item = this.#items[0];
    if (item !== undefined) return Promise.resolve(this.#taken(item));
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
    const reader = this.#readers.shift();
    if (reader !== undefined) reader(this.#taken(this.#items[0]!));
  }

  /** Takes a chunk off the queue; leaves the end and the error. */
  #taken(item: Item): Item {
    if (item.kind === 'chunk') {
      this.#items.shift();
      item.taken();
    }
    return item;
  }
}
