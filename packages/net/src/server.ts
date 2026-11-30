import type { Socket } from 'node:net';

import type { Endpoint, Handler, ListenOptions, Listener } from './endpoint.ts';

/** `pauseOnConnect` and `highWaterMark` go to the endpoint's listen, since a socket has them from its creation (ADR 0008). */
export interface ServerOptions extends ListenOptions {
  /** Set on each accepted socket before the handler gets it. Default false, as node:net. */
  readonly allowHalfOpen?: boolean;
}

/** A server while it listens on one endpoint. Only `Server#serve` makes one. */
export interface Serving<A> extends AsyncDisposable {
  /** Where a client connects: the address of the endpoint's listener. */
  readonly address: A;
  /** The accepted sockets that are open now. */
  readonly connections: number;
  /** Stops the accepts, destroys each accepted socket, waits for each close. */
  close(): Promise<void>;
  /**
   * Stops the accepts, waits until each accepted socket has closed; at the
   * abort of signal, destroys the rest, waits for their close, and rejects
   * with `signal.reason`.
   */
  shutdown(signal: AbortSignal): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

/** What to do with each connection. It listens on nothing until `serve()`. */
export class Server {
  readonly #handler: Handler;
  readonly #allowHalfOpen: boolean;
  readonly #listen: ListenOptions;

  constructor(
    handler: Handler,
    { allowHalfOpen = false, ...listen }: ServerOptions = {},
  ) {
    this.#handler = handler;
    this.#allowHalfOpen = allowHalfOpen;
    this.#listen = listen;
  }

  /** Listens on `endpoint`; resolves when it listens. */
  async serve<A>(endpoint: Endpoint<A>): Promise<Serving<A>> {
    const sockets = new AcceptedSockets();
    const listener = await endpoint.listen((socket) => {
      socket.allowHalfOpen = this.#allowHalfOpen;
      sockets.add(socket);
      this.#handler(socket);
    }, this.#listen);
    return new ListeningServing(listener, sockets);
  }
}

/** Each socket that a serving accepted, from the accept to its `close` event. */
class AcceptedSockets {
  readonly #open = new Set<Socket>();

  get size(): number {
    return this.#open.size;
  }

  /** A reset of the peer is normal; the handler still sees each error in its reads and writes. */
  add(socket: Socket): void {
    socket.on('error', ignore);
    this.#open.add(socket);
    socket.once('close', () => {
      this.#open.delete(socket);
    });
  }

  /** Destroys each open socket; true when one was open. */
  destroy(): boolean {
    for (const socket of this.#open) socket.destroy();
    return this.#open.size > 0;
  }

  /** Resolves when each socket that is open now has emitted `close`. */
  async closed(): Promise<void> {
    await Promise.all(
      [...this.#open].map(
        (socket) =>
          new Promise<void>((resolve) => {
            socket.once('close', () => {
              resolve();
            });
          }),
      ),
    );
  }
}

/** What a phase of a serving ends. */
interface Parts {
  readonly listener: Listener<unknown>;
  readonly sockets: AcceptedSockets;
}

/** What `close()` and `shutdown()` do in a phase of a serving (State, GoF). */
interface Phase {
  close(parts: Parts): Promise<void>;
  shutdown(parts: Parts, signal: AbortSignal): Promise<void>;
}

/** The listener's close waits until each connection has ended, so the sockets are destroyed before the wait (ADR 0005). */
async function closed({ listener, sockets }: Parts): Promise<void> {
  const closing = listener.close();
  sockets.destroy();
  await Promise.all([closing, sockets.closed()]);
}

/** The listener has closed and each socket that is open now has emitted `close`. */
async function ended({ listener, sockets }: Parts): Promise<void> {
  await Promise.all([listener.close(), sockets.closed()]);
}

/** The serving listens: the first close or shutdown ends it. */
const listening: Phase = {
  close: closed,

  async shutdown(parts, signal) {
    const end = ended(parts);
    const { promise: abort, resolve } = Promise.withResolvers<'aborted'>();
    const onAbort = () => {
      resolve('aborted');
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    try {
      const first = await Promise.race([
        end.then(() => 'ended' as const),
        abort,
      ]);
      const forced = first === 'aborted' && parts.sockets.destroy();
      await end;
      if (forced) throw signal.reason;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  },
};

/** A close or shutdown began: a later call waits for the same end, and a close is the abort of a shutdown (ADR 0005). */
const ending: Phase = {
  close: closed,
  shutdown: ended,
};

class ListeningServing<A> implements Serving<A> {
  readonly #listener: Listener<A>;
  readonly #sockets: AcceptedSockets;
  #phase: Phase = listening;

  constructor(listener: Listener<A>, sockets: AcceptedSockets) {
    this.#listener = listener;
    this.#sockets = sockets;
  }

  get address(): A {
    return this.#listener.address;
  }

  get connections(): number {
    return this.#sockets.size;
  }

  close(): Promise<void> {
    return this.#next().close(this.#parts());
  }

  shutdown(signal: AbortSignal): Promise<void> {
    return this.#next().shutdown(this.#parts(), signal);
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  #next(): Phase {
    const phase = this.#phase;
    this.#phase = ending;
    return phase;
  }

  #parts(): Parts {
    return { listener: this.#listener, sockets: this.#sockets };
  }
}

/** A reset of the peer is normal in a test, and an `error` with no listener ends the process. */
function ignore(): void {}
