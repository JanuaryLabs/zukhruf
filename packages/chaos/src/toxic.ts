import type { Clock } from '@zukhruf/async';

/** `upstream` is from the client to the server, `downstream` from the server to the client. Toxiproxy's `stream`. */
export type Stream = 'upstream' | 'downstream';

/** What a toxic gets for one stream of one connection. Toxiproxy's `ToxicStub`. */
export interface ToxicStub {
  readonly clock: Clock;
  /**
   * Aborts at the removal of the toxic, and at the disposal of the proxy
   * (Toxiproxy's `stub.Interrupt`): `chunks` then ends, `pipe` writes what it
   * holds at once and returns, and each chunk that it did not take goes on.
   */
  readonly signal: AbortSignal;
  /**
   * Sends `chunk` to the other side. Resolves when the next stage, or the
   * socket that receives, takes it. Toxiproxy's `stub.WriteOutput`.
   */
  write(chunk: Buffer): Promise<void>;
  /** Ends both sockets with a TCP reset. */
  reset(): void;
  /** Destroys both sockets. */
  close(): void;
}

/** A fault on one stream of each connection of a proxy (Strategy, GoF). */
export interface Toxic {
  readonly stream: Stream;
  /**
   * Reads the chunks of one stream of one connection, and writes with
   * `stub.write` the chunks that reach the other side: none, when the fault
   * drops them. Toxiproxy's `Pipe(stub)`. Its return sends the end on; a
   * `pipe` that never returns holds the end. A throw of `chunks` is an error
   * of the socket that sends; a `pipe` that does not catch it ends the
   * connection.
   */
  pipe(chunks: AsyncIterable<Buffer>, stub: ToxicStub): Promise<void>;
}
