import { channel } from 'node:diagnostics_channel';
import {
  type IncomingMessage,
  type Server as NodeHttpServer,
  type ServerOptions as NodeHttpServerOptions,
  type ServerResponse,
  createServer,
} from 'node:http';
import { Socket, SocketAddress } from 'node:net';
import type { Duplex } from 'node:stream';

import type { Endpoint } from '../endpoint.ts';
import { Server, type Serving } from '../server.ts';

/** A request listener of node:http. A rejection stays unhandled and fails the process. */
export type HttpHandler = (
  request: IncomingMessage,
  response: ServerResponse,
) => unknown;

export interface HttpServerOptions extends NodeHttpServerOptions {
  /** A listener of the upgrade event. The serving destroys its socket at the close. */
  readonly upgrade?: (
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ) => void;
}

/** An HTTP serving. Only an endpoint with a SocketAddress gives it an origin. */
export type HttpServing<A> = Serving<A> &
  (A extends SocketAddress ? { readonly origin: string } : unknown);

/** A server whose handler gives each accepted socket to an `http.Server` of its serving, as Go's `http.Server.Serve(l)`. */
export class HttpServer {
  readonly #handler: HttpHandler;
  readonly #options: HttpServerOptions;

  constructor(handler: HttpHandler, options: HttpServerOptions = {}) {
    this.#handler = handler;
    this.#options = options;
  }

  serve(endpoint: Endpoint<SocketAddress>): Promise<HttpServing<SocketAddress>>;
  serve<A>(endpoint: Endpoint<A>): Promise<HttpServing<A>>;
  async serve<A>(
    endpoint: Endpoint<A>,
  ): Promise<Serving<A> & { readonly origin?: string }> {
    const { upgrade, ...options } = this.#options;
    const { noDelay = true, keepAlive, keepAliveInitialDelay } = options;
    const handler = this.#handler;
    const connections = new HttpConnections(
      // An idle connection stays open until the serving ends, as with Go's
      // `http.Server` without an `IdleTimeout`: Node's keep-alive timer (5 s
      // plus a 1 s buffer) destroys a connection whose next request it has not
      // read yet when the event loop stalls past it (#7431).
      createServer({ keepAliveTimeout: 0, ...options }, (request, response) => {
        connections.request(request.socket, response);
        void handler(request, response);
      }),
      upgrade,
    );
    const clients = new ClientSockets();
    try {
      const serving = await new Server((socket) => {
        // `http.Server` has its own `net.Server` set these at the accept, and
        // it accepts none of these sockets (ADR 0009).
        socket.setNoDelay(noDelay);
        socket.setKeepAlive(keepAlive, keepAliveInitialDelay);
        connections.accept(socket);
      }).serve(endpoint);
      const { address } = serving;
      if (address instanceof SocketAddress) {
        return new TcpHttpServing(serving, address, connections, clients);
      }
      clients.stop();
      return new HttpServingOf(serving, connections, noClients);
    } catch (error) {
      clients.stop();
      connections.end();
      throw error;
    }
  }
}

/** The sockets that a serving gave its `http.Server`, and whether a request is in flight on each, as Go keeps `ConnState`. */
class HttpConnections {
  /** Each accepted socket until its close, also an upgraded one. */
  readonly accepted = new Set<Socket>();
  /** The requests in flight on each HTTP connection; an upgraded socket leaves it. */
  readonly #inFlight = new Map<Socket, number>();
  readonly #http: NodeHttpServer;
  /** What happens to a connection when its last request in flight ends: it stays open until the serving shuts down. */
  #idle: (socket: Socket) => void = keepOpen;

  constructor(http: NodeHttpServer, upgrade: HttpServerOptions['upgrade']) {
    this.#http = http;
    // Node starts its check of `headersTimeout` and `requestTimeout`, and the
    // list of connections that it reads, at this event, and `http` never
    // listens. A connection made before the event is never in the list (ADR 0009).
    http.emit('listening');
    if (upgrade === undefined) return;
    http.on('upgrade', (request: IncomingMessage, socket: Duplex, head) => {
      this.#inFlight.delete(request.socket);
      upgrade(request, socket, head);
    });
  }

  accept(socket: Socket): void {
    this.accepted.add(socket);
    this.#inFlight.set(socket, 0);
    socket.once('close', () => {
      this.accepted.delete(socket);
      this.#inFlight.delete(socket);
    });
    this.#http.emit('connection', socket);
  }

  request(socket: Socket, response: ServerResponse): void {
    this.#inFlight.set(socket, (this.#inFlight.get(socket) ?? 0) + 1);
    response.once('close', () => {
      const left = (this.#inFlight.get(socket) ?? 1) - 1;
      this.#inFlight.set(socket, left);
      if (left === 0) this.#idle(socket);
    });
  }

  /** Ends each idle connection now, and each other one after its response, as Go's `Shutdown`. */
  shutDown(): void {
    this.#idle = (socket) => {
      socket.destroySoon();
    };
    for (const [socket, inFlight] of this.#inFlight) {
      if (inFlight === 0) socket.destroy();
    }
  }

  /** Ends Node's check of the timeouts, which would keep the `http.Server` and its handler in memory. */
  end(): void {
    this.#http.close();
  }
}

/** A connection that an end closes, and the client sockets of this process at its other side. */
interface Pair {
  readonly connection: Socket;
  readonly peers: readonly Socket[];
}

/** The client sockets of this process that an end of a serving waits for. */
interface Clients {
  pairs(connections: Iterable<Socket>): Pair[];
  stop(): void;
}

/** A pipe gives a client socket no address to pair with a connection (Node.js 26: `remoteAddress` and `localPort` are undefined). */
const noClients: Clients = {
  pairs: () => [],
  stop() {},
};

class HttpServingOf<A> implements Serving<A> {
  readonly #serving: Serving<A>;
  readonly #connections: HttpConnections;
  readonly #clients: Clients;

  constructor(
    serving: Serving<A>,
    connections: HttpConnections,
    clients: Clients,
  ) {
    this.#serving = serving;
    this.#connections = connections;
    this.#clients = clients;
  }

  get address(): A {
    return this.#serving.address;
  }

  get connections(): number {
    return this.#serving.connections;
  }

  /**
   * The close of the serving; then it destroys each client socket of this
   * process that pairs with a connection that the close destroyed, and waits
   * for the first `close` of each pair, so that undici clears its timers
   * before the next test fakes them (testing ADR 0030 and its amendment).
   */
  async close(): Promise<void> {
    const pairs = this.#clients.pairs(this.#connections.accepted);
    try {
      await this.#serving.close();
    } finally {
      this.#connections.end();
      await Promise.all(
        pairs
          .filter(
            ({ connection, peers }) => connection.destroyed && peers.length > 0,
          )
          .map(({ peers }) => Promise.race(peers.map(destroyed))),
      );
      this.#clients.stop();
    }
  }

  /** The shutdown of the serving, which ends each idle connection at once and each other one after its response. A client of this process reads the end of each connection itself. */
  async shutdown(signal: AbortSignal): Promise<void> {
    const end = this.#serving.shutdown(signal);
    this.#connections.shutDown();
    try {
      await end;
    } finally {
      this.#connections.end();
      this.#clients.stop();
    }
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}

/** An HTTP serving on TCP: it has an origin, as httptest's `Server.URL`. */
class TcpHttpServing<A> extends HttpServingOf<A> {
  readonly origin: string;

  constructor(
    serving: Serving<A>,
    address: SocketAddress,
    connections: HttpConnections,
    clients: ClientSockets,
  ) {
    super(serving, connections, clients.at(address));
    const host =
      address.family === 'ipv6' ? `[${address.address}]` : address.address;
    this.origin = `http://${host}:${address.port}`;
  }
}

/** Each client socket of this process, from Node's `net.client.socket` diagnostics channel. */
class ClientSockets {
  readonly #sockets = new Set<Socket>();
  readonly #channel = channel('net.client.socket');
  readonly #record = (message: unknown) => {
    const socket: unknown = Reflect.get(Object(message), 'socket');
    if (!(socket instanceof Socket)) return;
    this.#sockets.add(socket);
    socket.once('close', () => {
      this.#sockets.delete(socket);
    });
  };

  constructor() {
    this.#channel.subscribe(this.#record);
  }

  /** Pairs each connection with the open client sockets connected to `address` from its remote port. */
  at(address: SocketAddress): Clients {
    return {
      pairs: (connections) =>
        [...connections].map((connection) => ({
          connection,
          peers: [...this.#sockets].filter(
            (client) =>
              !client.destroyed &&
              client.remoteAddress === address.address &&
              client.remotePort === address.port &&
              client.localPort === connection.remotePort,
          ),
        })),
      stop: () => {
        this.stop();
      },
    };
  }

  stop(): void {
    this.#channel.unsubscribe(this.#record);
  }
}

/** Destroys `client` and resolves at its `close`, or at once when it has closed. */
function destroyed(client: Socket): Promise<void> {
  if (client.closed) return Promise.resolve();
  return new Promise((resolve) => {
    client.once('close', () => {
      resolve();
    });
    client.destroy();
  });
}

function keepOpen(): void {}
