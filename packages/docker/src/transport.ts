import { once } from 'node:events';
import {
  Agent,
  type AgentOptions,
  type ClientRequest,
  type ClientRequestArgs,
  type RequestOptions,
  request,
} from 'node:http';
import { connect } from 'node:net';
import type { Duplex } from 'node:stream';

import { Backoff, type Clock, delay } from '@zukhruf/async';

import { ClientDisposedError } from './errors.ts';

/**
 * One connection to the engine. The keep-alive agent refs a connection that
 * it gives to a request and unrefs one that it keeps idle (`keepSocketAlive`
 * and `reuseSocket` of Node's http.Agent), and it calls setKeepAlive() and
 * setTimeout() on each one that it keeps.
 */
export interface EngineConnection extends Duplex {
  ref(): unknown;
  unref(): unknown;
  setKeepAlive(enable?: boolean, initialDelay?: number): unknown;
  setTimeout(timeout: number): unknown;
}

/** How a transport reaches its engine. */
export interface Dialer {
  /**
   * Opens one connection: at once, as a named pipe's net.connect() gives a
   * socket that connects after, or when it opened, as a Unix socket that
   * connected or an SSH channel. A named pipe's failure comes as its 'error';
   * a Unix socket's or a channel's as the rejection.
   */
  dial(): EngineConnection | Promise<EngineConnection>;
  /** Ends the input of a hijacked connection, and keeps its output open. */
  endInput(connection: Duplex): void;
  /** True for an error that a connection of this dialer fails with, before the engine answered. */
  isConnectionFailure(error: unknown): boolean;
  /** Closes what the connections run on, after each connection closed. */
  close(): Promise<void>;
}

/** The connection codes that are a ConnectionFailedError when they come before the answer. ECONNRESET is also the "socket hang up" of Node. */
const CONNECTION_FAILURES = new Set([
  'ENOENT',
  'ECONNREFUSED',
  'EAGAIN',
  'EACCES',
  'EPIPE',
  'ECONNRESET',
]);

/** True for the error of a socket that did not open or broke before the answer, with one of the codes of CONNECTION_FAILURES. */
export function isSocketFailure(error: unknown): boolean {
  const code: unknown = Reflect.get(Object(error), 'code');
  return typeof code === 'string' && CONNECTION_FAILURES.has(code);
}

/**
 * The codes of a connect to a Unix socket whose queue of connections that the
 * engine did not accept yet is full. macOS refuses the connect (ECONNREFUSED,
 * unp_connect of XNU); Linux gives EAGAIN to a connect that does not block,
 * and Node's connects do not block (unix_stream_connect). A socket file with
 * no listener also gives ECONNREFUSED.
 */
const FULL_QUEUE = new Set(['ECONNREFUSED', 'EAGAIN']);

/** The longest time that a dial waits for a place in a full queue, from its first connect (ADR 0018). */
const FULL_QUEUE_WAIT_MS = 250;

/** The waits between the connects to a full queue: exponential, with full jitter, so the clients of one burst spread (ADR 0018). */
const FULL_QUEUE_BACKOFF = new Backoff({
  initial: 5,
  multiplier: 2,
  max: 40,
  jitter: { kind: 'full' },
});

/**
 * The connections to an engine through a Unix socket. A connect that finds
 * the queue of the socket full connects again after a short wait, for at most
 * FULL_QUEUE_WAIT_MS, as a connect that blocks waits on Linux. No request
 * went out on a connect that failed, so no request goes twice.
 */
export class UnixSocketDialer implements Dialer {
  readonly #socketPath: string;
  readonly #clock: Clock;
  /** Aborts when the transport closes: a dial stops its connect and its wait. */
  readonly #closed = new AbortController();

  constructor(socketPath: string, clock: Clock) {
    this.#socketPath = socketPath;
    this.#clock = clock;
  }

  async dial(): Promise<EngineConnection> {
    const signal = this.#closed.signal;
    const deadline = this.#clock.performance.now() + FULL_QUEUE_WAIT_MS;
    for (let retries = 0; ; retries++) {
      const socket = connect(this.#socketPath);
      try {
        await once(socket, 'connect', { signal });
        return socket;
      } catch (error) {
        socket.destroy();
        const wait = FULL_QUEUE_BACKOFF.duration(retries);
        const code: unknown = Reflect.get(Object(error), 'code');
        if (
          typeof code !== 'string' ||
          !FULL_QUEUE.has(code) ||
          this.#clock.performance.now() + wait > deadline
        ) {
          throw error;
        }
        await delay(wait, { clock: this.#clock, signal });
      }
    }
  }

  /** A Unix socket shuts down its write side. */
  endInput(connection: Duplex): void {
    connection.end();
  }

  isConnectionFailure(error: unknown): boolean {
    return isSocketFailure(error);
  }

  /** Stops each dial that waits. A socket needs nothing more than its own close. */
  close(): Promise<void> {
    this.#closed.abort(new ClientDisposedError());
    return Promise.resolve();
  }
}

/**
 * The connections to an engine through a Windows named pipe. A connect to a
 * busy pipe waits in libuv, up to 30 s (WaitNamedPipeW in
 * pipe_connect_thread_proc of src/win/pipe.c), so the dialer does not wait.
 */
export class NamedPipeDialer implements Dialer {
  readonly #pipePath: string;

  constructor(pipePath: string) {
    this.#pipePath = pipePath;
  }

  dial(): EngineConnection {
    return connect(this.#pipePath);
  }

  /**
   * A named pipe has no shutdown of one side: the engine reads a message of
   * zero bytes as the end, as CloseWrite of go-winio sends it.
   */
  endInput(connection: Duplex): void {
    connection.write(Buffer.alloc(0));
    connection.end();
  }

  isConnectionFailure(error: unknown): boolean {
    return isSocketFailure(error);
  }

  /** A pipe needs nothing more than its own close. */
  close(): Promise<void> {
    return Promise.resolve();
  }
}

/** An agent of a transport: each new connection comes from the dialer. */
class DialerAgent extends Agent {
  readonly #dial: () => EngineConnection | Promise<EngineConnection>;

  constructor(
    dial: () => EngineConnection | Promise<EngineConnection>,
    options: AgentOptions,
  ) {
    super(options);
    this.#dial = dial;
  }

  /** A connection that opens later goes to the callback, as Node's Agent takes it (`createSocket` in Node's _http_agent.js). */
  override createConnection(
    _options: ClientRequestArgs,
    callback: (error: Error | null, connection?: Duplex) => void,
  ): Duplex | undefined {
    const dialed = this.#dial();
    if (!(dialed instanceof Promise)) return dialed;
    dialed.then(
      (connection) => callback(null, connection),
      (error: unknown) =>
        callback(Error.isError(error) ? error : new Error(String(error))),
    );
    return undefined;
  }
}

/**
 * The HTTP connections of a client to its engine, over the connections of a
 * dialer. It keeps idle connections for the next request, and an idle
 * connection does not keep the process running: the agent unrefs each one
 * that it keeps.
 */
export class Transport {
  readonly #dialer: Dialer;
  readonly #agent: DialerAgent;
  /** Keeps no connection: each request of it opens a new one, which closes after the answer. */
  readonly #newConnections: DialerAgent;
  /** Each connection until it closes, also after an upgrade takes it from the agent. */
  readonly #connections = new Map<Duplex, EngineConnection>();

  constructor(dialer: Dialer) {
    this.#dialer = dialer;
    const hold = (connection: EngineConnection): EngineConnection => {
      this.#connections.set(connection, connection);
      connection.once('close', () => {
        this.#connections.delete(connection);
      });
      return connection;
    };
    const dial = () => {
      const dialed = dialer.dial();
      return dialed instanceof Promise ? dialed.then(hold) : hold(dialed);
    };
    this.#agent = new DialerAgent(dial, { keepAlive: true });
    this.#newConnections = new DialerAgent(dial, { keepAlive: false });
  }

  /** A request on an idle connection that the agent kept, or on a new one when none is idle. */
  request(options: RequestOptions): ClientRequest {
    return request({ ...options, agent: this.#agent });
  }

  /**
   * A request on a new connection of the dialer, outside the agent: it takes
   * no kept connection, and its connection closes after the answer.
   */
  requestOnNewConnection(options: RequestOptions): ClientRequest {
    return request({ ...options, agent: this.#newConnections });
  }

  /** Ends the input of a hijacked connection, and keeps its output open. */
  endInput(socket: Duplex): void {
    this.#dialer.endInput(socket);
  }

  /** Lets a connection in use, such as a hijacked one, end without the process waiting for it. */
  unref(socket: Duplex): void {
    this.#connections.get(socket)?.unref();
  }

  /** True for an error of a request that is a ConnectionFailedError when it comes before the answer. */
  isConnectionFailure(error: unknown): boolean {
    return this.#dialer.isConnectionFailure(error);
  }

  /**
   * Closes each connection, idle, in use or upgraded, then what they run on,
   * and resolves when each one is closed. A dial that opens while the
   * connections close, such as one that waited for a full queue, gives a
   * connection that the second pass closes: after the close of the dialer, no
   * dial opens.
   */
  async close(): Promise<void> {
    this.#agent.destroy();
    this.#newConnections.destroy();
    await this.#closeConnections();
    await this.#dialer.close();
    await this.#closeConnections();
  }

  async #closeConnections(): Promise<void> {
    // A connection in the map has not emitted 'close', also when it is
    // destroyed: `closed` of a destroyed net.Socket is true before the event.
    // The wait is not once() of node:events, which rejects on the 'error' of
    // a connection that the client destroyed with the error of the disposal.
    await Promise.all(
      [...this.#connections.values()].map((connection) => {
        const closed = new Promise<void>((resolve) => {
          connection.once('close', () => resolve());
        });
        connection.destroy();
        return closed;
      }),
    );
  }
}
