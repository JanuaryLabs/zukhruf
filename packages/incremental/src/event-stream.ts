import { Readable, type ReadableOptions, finished } from 'node:stream';

/**
 * Node's object-mode Readable whose iteration types each event, and whose
 * iterator ends a loop that the host leaves only when the stream has closed.
 * The Readable of @types/node has no type parameter, so its `for await` gives
 * `any`, and an intersection with AsyncIterable<Event> does too: only a
 * redeclared iterator types it. The operators (`filter`, `take`, `find`) stay
 * as @types/node declares them, so an event in their callbacks is `any`.
 */
export interface EventStream<Event> extends Readable {
  [Symbol.asyncIterator](): NodeJS.AsyncIterator<Event>;
}

/**
 * The events of a generator that holds a resource. Node's iterator destroys
 * the stream when the host leaves the loop and does not wait for the
 * generator's `finally`. This one waits, as the iterator of `fs.Dir` waits for
 * its handle to close, so what the generator held is free after a `break`.
 */
export function eventStream<Event>(
  events: AsyncGenerator<Event>,
  options: Pick<ReadableOptions, 'destroy'> & {
    readonly highWaterMark: number;
  },
): EventStream<Event> {
  const stream = Readable.from(events, options);
  return Object.assign(stream, {
    async *[Symbol.asyncIterator](): AsyncGenerator<Event, undefined> {
      try {
        yield* stream.iterator();
      } finally {
        // The callback takes no error: a `break` ends the stream with an
        // AbortError, and `yield*` has already thrown an error of the stream.
        await new Promise<void>((resolve) => {
          const cleanup = finished(stream, () => {
            cleanup();
            resolve();
          });
        });
      }
    },
  });
}
