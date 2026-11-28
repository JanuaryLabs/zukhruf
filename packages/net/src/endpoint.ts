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

/** Where a server listens. `PipeEndpoint` of `@zukhruf/pipes` is one. */
export interface Endpoint<A> {
  /** Resolves with a listener when it listens. */
  listen(handler: Handler): Promise<Listener<A>>;
}
