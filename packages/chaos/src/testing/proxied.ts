import assert from 'node:assert/strict';
import { once } from 'node:events';
import { type Socket, connect } from 'node:net';
import { setImmediate, setTimeout as sleep } from 'node:timers/promises';

import type { Clock } from '@zukhruf/async';
import { Server, TcpEndpoint } from '@zukhruf/net';

import { Proxy } from '../index.ts';

/** One connection through the proxy: the client's socket, and the socket that the upstream server accepted for it. */
export interface Ends {
  readonly client: Socket;
  readonly server: Socket;
}

export interface Proxied extends AsyncDisposable {
  readonly proxy: Proxy;
  /** Connects a client through the proxy, and resolves when the upstream has accepted it. */
  connect(): Promise<Ends>;
}

/**
 * A real upstream server that keeps each socket it accepts, a proxy to it on
 * `clock`, and a serving of the proxy with `allowHalfOpen`, as the README
 * wires them. Disposal ends them in the README's order.
 */
export async function proxied(clock: Clock = globalThis): Promise<Proxied> {
  const accepted: Socket[] = [];
  const upstream = await new Server((socket) => accepted.push(socket), {
    allowHalfOpen: true,
  }).serve(new TcpEndpoint());
  const proxy = new Proxy(
    { host: upstream.address.address, port: upstream.address.port },
    { clock },
  );
  const serving = await new Server(proxy.forward, {
    allowHalfOpen: true,
  }).serve(new TcpEndpoint());
  const clients: Socket[] = [];
  return {
    proxy,
    async connect() {
      const count = accepted.length;
      const client = connect({
        host: serving.address.address,
        port: serving.address.port,
        allowHalfOpen: true,
      });
      client.on('error', () => {});
      clients.push(client);
      await once(client, 'connect');
      await eventually(() => accepted.length > count, 'the upstream accepts');
      return { client, server: accepted[count]! };
    },
    async [Symbol.asyncDispose]() {
      for (const client of clients) client.destroy();
      await serving.close();
      await proxy[Symbol.asyncDispose]();
      await upstream.close();
    },
  };
}

/** What a socket has read, and how it ended, from the state of the socket. */
export class Received {
  readonly #socket: Socket;
  readonly #chunks: string[] = [];

  constructor(socket: Socket) {
    this.#socket = socket;
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => this.#chunks.push(chunk));
    socket.on('error', () => {});
  }

  get text(): string {
    return this.#chunks.join('');
  }

  get ended(): boolean {
    return this.#socket.readableEnded;
  }

  get closed(): boolean {
    return this.#socket.closed;
  }

  /** The code of the error of the socket, when it has one. */
  get error(): string | undefined {
    const error: unknown = this.#socket.errored;
    return Error.isError(error) ? Reflect.get(error, 'code') : undefined;
  }
}

/** Polls `check` on the real clock until it holds, for at most 5 s. */
export async function eventually(
  check: () => boolean,
  what: string,
): Promise<void> {
  const end = performance.now() + 5_000;
  while (!check()) {
    assert.ok(performance.now() < end, `timed out: ${what}`);
    await setImmediate();
  }
}

/** Time on the real clock for bytes that would pass to arrive, before a test says that none did. */
export function settle(): Promise<void> {
  return sleep(100);
}
