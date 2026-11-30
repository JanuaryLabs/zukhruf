import type { Socket } from 'node:net';

/** Gets each accepted socket, as the `connectionListener` of `net.createServer`. */
export type Handler = (socket: Socket) => void;

/** Accepts connections and gives each one to a handler. Its close leaves each accepted socket open. Go's net.Listener. */
export interface Listener<A> extends AsyncDisposable {
  /** Where a client connects. Go's `Listener.Addr()`. */
  readonly address: A;
  /** Stops the accepts; resolves when the listener has closed. */
  close(): Promise<void>;
}

/** How the listener accepts each socket, as the options of `net.createServer`. */
export interface ListenOptions {
  /** Each accepted socket reads nothing until resumed, so a child process that gets it reads the client's first bytes. Default false, as node:net (ADR 0008). */
  readonly pauseOnConnect?: boolean;
  /** The `readableHighWaterMark` and `writableHighWaterMark` of each accepted socket, which exist only from its creation. Default node's (ADR 0008). */
  readonly highWaterMark?: number;
}

/** Where a server listens. `PipeEndpoint` of `@zukhruf/pipes` is one. */
export interface Endpoint<A> {
  /** Resolves with a listener when it listens. */
  listen(handler: Handler, options?: ListenOptions): Promise<Listener<A>>;
}
