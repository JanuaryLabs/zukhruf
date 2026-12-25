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
 *
 * The generator returns a failure of the host's own work, and that ends the
 * stream. It throws the reason of `signal`, or an error of this package. An
 * error of this package comes out of every way to leave: it is the error of
 * the stream's close, and a `break` throws it, as the iterator of `fs.Dir`
 * throws the error of its close (ADR 0006). `Symbol.asyncDispose` tells what a
 * `break` tells, whether the run ended before the call or after it.
 */
export function eventStream<Event>(
  events: AsyncGenerator<Event, Error | undefined>,
  {
    // Not for the Readable: it would end the stream before the work in flight.
    signal,
    ...options
  }: Pick<ReadableOptions, 'destroy'> & {
    readonly signal: AbortSignal;
    readonly highWaterMark: number;
  },
): EventStream<Event> {
  let own: { readonly error: unknown } | undefined;
  const watch = async <Result>(step: Promise<Result>): Promise<Result> => {
    try {
      return await step;
    } catch (error) {
      if (error !== signal.reason) own = { error };
      throw error;
    }
  };
  const throwOwn = (): void => {
    if (own !== undefined) throw own.error;
  };
  const watched: AsyncIterator<Event, undefined> = {
    async next() {
      const { done, value } = await watch(events.next());
      if (!done) return { done: false, value };
      if (value === undefined) return { done: true, value };
      throw value;
    },
    // Readable.from calls it when the stream is destroyed, after the step in
    // flight, and gives its error to the `error` event. It drops that of `next`.
    async return() {
      await watch(events.return(undefined));
      throwOwn();
      return { done: true, value: undefined };
    },
  };
  const stream = Readable.from(
    { [Symbol.asyncIterator]: () => watched },
    options,
  );
  const closed = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
      // The callback takes no error: a `break` ends the stream with an
      // AbortError, and `yield*` has already thrown an error of the stream.
      const cleanup = finished(stream, () => {
        cleanup();
        resolve();
      });
    });
    throwOwn();
  };
  return Object.assign(stream, {
    // Node's own dispose rejects with the end of the run, when that came first.
    async [Symbol.asyncDispose](): Promise<void> {
      await Promise.allSettled([
        Readable.prototype[Symbol.asyncDispose].call(stream),
      ]);
      throwOwn();
    },
    async *[Symbol.asyncIterator](): AsyncGenerator<Event, undefined> {
      try {
        yield* stream.iterator();
      } finally {
        await closed();
      }
    },
  });
}
