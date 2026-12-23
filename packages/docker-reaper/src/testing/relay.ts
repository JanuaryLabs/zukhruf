import { EventEmitter, once } from 'node:events';
import { type Socket, connect as connectSocket, createServer } from 'node:net';
import { join } from 'node:path';

import { Docker } from '@zukhruf/docker';
import { TemporaryFiles } from '@zukhruf/fs';

type Hold = 'request' | 'answer' | 'output';

/**
 * A relay to the engine's Unix socket. From `keepBack(marker)` on, it keeps
 * back what the engine sends on each connection whose client sent `marker`,
 * before or after the call, and also the end of that connection, until
 * `pass()`. With `hold: 'output'`, the first chunk still passes: it is the
 * answer that opens an attach. With `hold: 'request'`, the engine gets the
 * request only at `pass()`, also when its client is gone by then. `seen`
 * resolves when the engine has sent such an answer, or the client such a request,
 * and `kept()` counts the connections with one.
 * Its socket is in `directory`, by default a new one that goes with the relay.
 */
export async function relayTo(engineHost: string, directory?: string) {
  await using stack = new AsyncDisposableStack();
  const folder =
    directory ??
    stack.use(await new TemporaryFiles().directory('docker-reaper-')).path;
  const markers = new Map<string, Hold>();
  const seen = Promise.withResolvers<void>();
  const passed = Promise.withResolvers<void>();
  const sockets = new Set<Socket>();
  const kept = new Set<Socket>();
  const cuts = new Set<(marker: string) => void>();
  const requests = new Set<() => string>();
  const arrivals = new EventEmitter();
  // An attach with no input ends its side at once, and the output still comes.
  const server = createServer({ allowHalfOpen: true }, (client) => {
    const target = connectSocket(new URL(engineHost).pathname);
    for (const socket of [client, target]) {
      sockets.add(socket);
      socket.on('error', () => {
        client.destroy();
        target.destroy();
      });
    }
    let sent = '';
    let opened = false;
    requests.add(() => sent);
    cuts.add((marker) => {
      if (!sent.includes(marker)) return;
      client.destroy();
      target.destroy();
    });
    const isKept = () => markers.keys().some((marker) => sent.includes(marker));
    const holds = (kind: Hold) =>
      markers
        .entries()
        .some(([marker, hold]) => hold === kind && sent.includes(marker));
    const opens = () => !opened && holds('output');
    client.on('data', (chunk: Buffer) => {
      sent += chunk.toString('latin1');
      arrivals.emit('request');
      if (!holds('request')) {
        target.write(chunk);
        return;
      }
      kept.add(client);
      seen.resolve();
      void passed.promise.then(() => target.write(chunk));
    });
    target.on('data', (chunk: Buffer) => {
      if (!isKept() || opens()) {
        opened = isKept();
        client.write(chunk);
        return;
      }
      kept.add(client);
      seen.resolve();
      void passed.promise.then(() => client.write(chunk));
    });
    client.on('end', () => {
      if (!holds('request')) target.end();
    });
    target.on('end', () => {
      if (!isKept()) client.end();
    });
  });
  const path = join(folder, 'engine.sock');
  server.listen(path);
  await once(server, 'listening');
  stack.defer(async () => {
    const closed = once(server, 'close');
    server.close();
    for (const socket of sockets) socket.destroy();
    await closed;
  });
  const disposal = stack.move();
  const host = `unix://${path}`;
  return {
    host,
    /** A client that reaches the engine through the relay. */
    connect: () => Docker.connect({ clock: globalThis, host }),
    keepBack: (marker: string, hold: Hold = 'answer') =>
      void markers.set(marker, hold),
    seen: seen.promise,
    kept: () => kept.size,
    /** Resolves when a client has sent `marker`, before or after the call. */
    async sent(marker: string, signal: AbortSignal) {
      while (![...requests].some((request) => request().includes(marker)))
        await once(arrivals, 'request', { signal });
    },
    pass: () => passed.resolve(),
    /** Ends each open connection whose client sent `marker`, by default all. */
    cut: (marker = '') => {
      for (const cut of cuts) cut(marker);
    },
    [Symbol.asyncDispose]: () => disposal.disposeAsync(),
  };
}

/** What only the start of the exec that holds a lease has in its request. */
export const EXEC_START = '/exec/';

/** Only the attach to a reaper has no input. */
export const REAPER_ATTACH = 'stdin=0';
