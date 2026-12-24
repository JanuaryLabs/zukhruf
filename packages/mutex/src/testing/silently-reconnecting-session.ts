import type { EventEmitter } from 'node:events';

import { Latch } from '@zukhruf/async';

/**
 * A connection that connects again by itself when the server ends it, and
 * tells the store nothing: no `error`, no `end`. The store's listeners hear
 * nothing. A query that fails on the ended connection runs again on the new
 * one. `reconnected` resolves once the new connection is up. Queries on the
 * new connection wait until `resume()`, so the test decides when the store
 * sees it. `open` connects with the driver of the subject, and each subject
 * builds its own session type over `query` and `current`.
 */
export async function silentlyReconnectingSession<
  Connection extends EventEmitter,
>(open: () => Promise<Connection>) {
  let current = await open();
  const first = current;
  const reconnected: PromiseWithResolvers<void> = Promise.withResolvers();
  const resumed = new Latch();
  let reconnectedYet = false;
  current.once('end', () => {
    open().then((next) => {
      current = next;
      reconnectedYet = true;
      reconnected.resolve();
    }, reconnected.reject);
  });
  return {
    /** The connection that the server ends. */
    first,
    /** The connection that the queries run on now. */
    current: () => current,
    async query<Result>(
      run: (connection: Connection) => Promise<Result>,
    ): Promise<Result> {
      try {
        if (!reconnectedYet) return await run(current);
      } catch {
        await reconnected.promise;
      }
      await resumed.wait();
      return run(current);
    },
    reconnected: reconnected.promise,
    resume: () => resumed.open(),
  };
}
