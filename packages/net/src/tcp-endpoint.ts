import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  type Server as NetServer,
  SocketAddress,
  createServer,
} from 'node:net';

import type { Endpoint, Handler, ListenOptions, Listener } from './endpoint.ts';

export interface TcpEndpointOptions {
  /** An IP address. Default '127.0.0.1'. */
  readonly host?: string;
  /** Default 0: a free port that the system chooses. */
  readonly port?: number;
}

/** A TCP host and port to listen on, over `net.Server.listen(port, host)`. .NET's `IPEndPoint`. */
export class TcpEndpoint implements Endpoint<SocketAddress> {
  readonly #host: string;
  readonly #port: number;

  constructor({ host = '127.0.0.1', port = 0 }: TcpEndpointOptions = {}) {
    this.#host = host;
    this.#port = port;
  }

  async listen(
    handler: Handler,
    { pauseOnConnect, highWaterMark }: ListenOptions = {},
  ): Promise<Listener<SocketAddress>> {
    const server = createServer({ pauseOnConnect, highWaterMark }, handler);
    try {
      server.listen(this.#port, this.#host);
      await once(server, 'listening');
    } catch (error) {
      server.close();
      throw error;
    }
    return new TcpListener(server);
  }
}

class TcpListener implements Listener<SocketAddress> {
  readonly address: SocketAddress;
  readonly #server: NetServer;

  constructor(server: NetServer) {
    this.#server = server;
    const info = server.address();
    assert.ok(info !== null && typeof info === 'object');
    const { address, port, family } = info;
    this.address = new SocketAddress({
      address,
      port,
      family: family === 'IPv6' ? 'ipv6' : 'ipv4',
    });
  }

  /** Node calls back at the `close` event, with `ERR_SERVER_NOT_RUNNING` only when an earlier call already closed the server. */
  close(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.#server.close((error) =>
        error && Reflect.get(error, 'code') !== 'ERR_SERVER_NOT_RUNNING'
          ? reject(error)
          : resolve(),
      );
    });
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
