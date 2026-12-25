import { once } from 'node:events';
import { type Socket, connect } from 'node:net';

import type { Clock } from '@zukhruf/async';
import type { Handler } from '@zukhruf/net';

import { ToxicLink } from './toxic-link.ts';
import type { Toxic } from './toxic.ts';

/** The real server that a proxy forwards to. Toxiproxy's `upstream`. */
export interface Upstream {
  /** A host name or an IP address. */
  readonly host: string;
  readonly port: number;
}

export interface ProxyOptions {
  /** The clock that the toxics wait on: `globalThis`, or a fake clock in a test (root ADR 0004). */
  readonly clock: Clock;
}

/** One toxic, from its add to the disposal of the add. */
interface Added {
  readonly toxic: Toxic;
}

/**
 * Forwards each connection that a `Server` of `@zukhruf/net` accepts to its
 * upstream, through its toxics. Toxiproxy's proxy, without the listen.
 */
export class Proxy implements AsyncDisposable {
  readonly #upstream: Upstream;
  readonly #clock: Clock;
  readonly #added: Added[] = [];
  readonly #connections = new Set<Connection>();
  readonly #sockets = new Set<Socket>();
  readonly #disposal = new AbortController();

  constructor(upstream: Upstream, { clock }: ProxyOptions) {
    this.#upstream = upstream;
    this.#clock = clock;
  }

  /** The handler that a `Server` of `@zukhruf/net` serves. */
  readonly forward: Handler = (client) => {
    void this.#forward(client);
  };

  /** Puts the toxic on its stream of each open and each later connection. */
  add(toxic: Toxic): Disposable {
    const added: Added = { toxic };
    this.#added.push(added);
    for (const connection of this.#connections) connection.add(added);
    return {
      [Symbol.dispose]: () => {
        const index = this.#added.indexOf(added);
        if (index === -1) return;
        this.#added.splice(index, 1);
        for (const connection of this.#connections) connection.remove(added);
      },
    };
  }

  /** Destroys each socket to the upstream, and waits for each close. */
  async [Symbol.asyncDispose](): Promise<void> {
    this.#disposal.abort();
    const closes = [...this.#sockets].map(closed);
    for (const socket of this.#sockets) socket.destroy();
    await Promise.all(closes);
  }

  async #forward(client: Socket): Promise<void> {
    if (this.#disposal.signal.aborted) {
      client.destroy();
      return;
    }
    const server = connect({
      host: this.#upstream.host,
      port: this.#upstream.port,
      allowHalfOpen: true,
    });
    server.on('error', ignore);
    this.#sockets.add(server);
    server.once('close', () => {
      this.#sockets.delete(server);
    });
    try {
      await once(server, 'connect', { signal: this.#disposal.signal });
    } catch {
      client.destroy();
      return;
    }
    const connection = new Connection(
      client,
      server,
      this.#clock,
      this.#disposal.signal,
    );
    this.#connections.add(connection);
    void Promise.all([closed(client), closed(server)]).then(() => {
      this.#connections.delete(connection);
      connection.end();
    });
    for (const added of this.#added) connection.add(added);
    connection.run();
  }
}

/** A client socket, its socket to the upstream, and a `ToxicLink` for each stream. */
class Connection {
  readonly #client: Socket;
  readonly #server: Socket;
  readonly #upstream: ToxicLink;
  readonly #downstream: ToxicLink;

  constructor(
    client: Socket,
    server: Socket,
    clock: Clock,
    disposal: AbortSignal,
  ) {
    this.#client = client;
    this.#server = server;
    const sockets = {
      clock,
      reset: () => {
        for (const socket of [client, server])
          if (!socket.destroyed) socket.resetAndDestroy();
      },
      close: () => {
        client.destroy();
        server.destroy();
      },
    };
    this.#upstream = new ToxicLink('upstream', sockets, disposal);
    this.#downstream = new ToxicLink('downstream', sockets, disposal);
  }

  add(added: Added): void {
    this.#link(added.toxic).add(added, added.toxic);
  }

  remove(added: Added): void {
    this.#link(added.toxic).remove(added);
  }

  run(): void {
    this.#upstream.run(this.#client, this.#server);
    this.#downstream.run(this.#server, this.#client);
  }

  /** Both sockets have closed, so a stage has nothing left to forward. */
  end(): void {
    this.#upstream.end();
    this.#downstream.end();
  }

  #link({ stream }: Toxic): ToxicLink {
    return stream === 'upstream' ? this.#upstream : this.#downstream;
  }
}

/** Resolves at the `close` of the socket, also after an `error`. */
function closed(socket: Socket): Promise<void> {
  return new Promise((resolve) => {
    if (socket.closed) resolve();
    else socket.once('close', () => resolve());
  });
}

/** An error of the socket to the upstream reaches the toxics through its read; this listener keeps it from ending the process. */
function ignore(): void {}
