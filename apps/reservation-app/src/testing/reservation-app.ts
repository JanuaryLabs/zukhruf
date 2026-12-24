import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Mutex } from '@zukhruf/mutex';
import { TicketQueueFileStore } from '@zukhruf/mutex/file-system';
import { NodeCommand } from '@zukhruf/process';
import { open } from '@zukhruf/sqlite-open';

const PRODUCT = 'product:42';

/** Serves the default export of the start file, and reports each answer as the access log of a web server does. */
const SERVE = `
  import { createServer } from 'node:http';
  import { getRequestListener } from '@hono/node-server';
  import app from './src/main.ts';

  const server = createServer(getRequestListener(async (request) => {
    const response = await app.fetch(request);
    process.send({ type: 'answered', status: response.status });
    return response;
  }));
  server.listen(0, '127.0.0.1', () => {
    process.send({ type: 'listening', port: server.address().port });
  });
`;

export interface StartingStock {
  readonly quantity: number;
  /** The token of the last holder that reserved. The holders of a new directory get the tokens 1, 2, 3. */
  readonly fence?: number;
}

export interface ReservationAppOptions {
  /** The temporary folder of the app. Two apps with one directory share the lock and the stock. */
  readonly directory: string;
  /** Default: the stock that the app starts with, one item. */
  readonly stock?: StartingStock | 'product not listed';
  readonly signal: AbortSignal;
}

function arrangeStock(
  file: string,
  stock: StartingStock | 'product not listed',
) {
  using database = open(file, { timeout: 1000 });
  database.prepare('DELETE FROM stock WHERE product = ?').run(PRODUCT);
  if (stock === 'product not listed') return;
  database
    .prepare('INSERT INTO stock (product, quantity, fence) VALUES (?, ?, ?)')
    .run(PRODUCT, stock.quantity, stock.fence ?? 0);
}

/** Starts src/main.ts in a process of its own and serves it on a free port. */
export async function startReservationApp({
  directory,
  stock,
  signal,
}: ReservationAppOptions) {
  const server = await new NodeCommand(SERVE, {
    name: 'reservation-app',
    cwd: fileURLToPath(new URL('../../', import.meta.url)),
    // os.tmpdir() reads TMPDIR on POSIX and TEMP on Windows.
    env: { ...process.env, TMPDIR: directory, TEMP: directory },
    clock: globalThis,
  }).start({ ready: { message: 'listening' }, signal });
  const { port } = await server.next('listening', { signal });
  const shared = join(directory, 'mutex');
  if (stock !== undefined) arrangeStock(join(shared, 'inventory.db'), stock);
  const queue = new Mutex(
    new TicketQueueFileStore(shared, { clock: globalThis }),
  );

  return {
    /** Sends one reservation. An abort of `leave` closes the connection of the client. */
    async reserve(leave: AbortSignal = signal) {
      const response = await fetch(`http://127.0.0.1:${String(port)}/reserve`, {
        method: 'POST',
        signal: leave,
      });
      const body: unknown = await response.json();
      return {
        status: response.status,
        outcome:
          typeof body === 'object' && body !== null && 'outcome' in body
            ? body.outcome
            : undefined,
      };
    },
    /** Holds the key of the product as another program of the directory does, until its disposal. */
    async holdKey(): Promise<AsyncDisposable> {
      const entered: PromiseWithResolvers<void> = Promise.withResolvers();
      const release: PromiseWithResolvers<void> = Promise.withResolvers();
      const held = queue.acquire(PRODUCT, async () => {
        entered.resolve();
        await release.promise;
      });
      await Promise.race([entered.promise, held]);
      return {
        [Symbol.asyncDispose]: async () => {
          release.resolve();
          await held;
        },
      };
    },
    /** The number of reservations that wait for the key of the product. */
    waiting: () => queue.waiting(PRODUCT),
    /** The status of the first answer of the app, also when its client has left. */
    async firstAnswer(): Promise<unknown> {
      const { status } = await server.next('answered', { signal });
      return status;
    },
    [Symbol.asyncDispose]: () => server[Symbol.asyncDispose](),
  };
}
