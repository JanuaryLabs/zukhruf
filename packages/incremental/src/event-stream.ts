import type { Readable } from 'node:stream';

/**
 * Node's object-mode Readable whose iteration types each event. The Readable
 * of @types/node has no type parameter, so its `for await` gives `any`, and
 * an intersection with AsyncIterable<Event> does too: only a redeclared
 * iterator types it. The operators (`filter`, `take`, `find`) stay as
 * @types/node declares them, so an event in their callbacks is `any`.
 */
export interface EventStream<Event> extends Readable {
  [Symbol.asyncIterator](): NodeJS.AsyncIterator<Event>;
}
