import type { Server } from 'node:net';

import type { PipeAddress } from './pipe-address.ts';
import type { PipeEndpoint } from './pipe-endpoint.ts';

// ownServer() reaches the private constructor through the bridge, which the
// class fills in its static block, so a host cannot make a PipeServer.
const bridge: {
  own: (endpoint: PipeEndpoint, server: Server) => PipeServer;
} = {
  own: () => {
    throw new Error('pipes: the PipeServer class has not loaded');
  },
};

/** Owns a `net.Server` that listens on the path of `endpoint`. `PipeEndpoint#listen` calls it; the package index does not export it. */
export function ownServer(endpoint: PipeEndpoint, server: Server): PipeServer {
  return bridge.own(endpoint, server);
}

/** The owner of the socket file while it listens on the path of one endpoint. */
export class PipeServer implements AsyncDisposable {
  readonly endpoint: PipeEndpoint;
  readonly #server: Server;

  static {
    bridge.own = (endpoint, server) => new PipeServer(endpoint, server);
  }

  private constructor(endpoint: PipeEndpoint, server: Server) {
    this.endpoint = endpoint;
    this.#server = server;
  }

  /** Where clients connect, as Go's `Listener.Addr()`: the address of its endpoint. */
  get address(): PipeAddress {
    return this.endpoint.address;
  }

  /** Lets the program exit while the server listens, as net.Server#unref. */
  unref(): this {
    this.#server.unref();
    return this;
  }

  /**
   * Stops listening; Node removes the socket file at the path. Resolves when
   * closed. Connections that are open stay open (Node's rule); the caller ends
   * them. A call after the first closes nothing more, as .NET's Dispose
   * ignores the calls after the first: it waits for the same close and
   * resolves. Node calls back at the `close` event, with
   * `ERR_SERVER_NOT_RUNNING` only when an earlier call already closed the
   * server.
   */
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
