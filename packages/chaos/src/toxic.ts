import type { Clock } from '@zukhruf/async';

/** `upstream` is from the client to the server, `downstream` from the server to the client. Toxiproxy's `stream`. */
export type Stream = 'upstream' | 'downstream';

/** What a toxic gets for one stream of one connection. Toxiproxy's `ToxicStub`. */
export interface ToxicStub {
  readonly clock: Clock;
  /**
   * Aborts at the removal of the toxic (Toxiproxy's `stub.Interrupt`), at the
   * disposal of the proxy, and when both sockets of the connection have closed:
   * `chunks` then ends, `pipe` writes what it holds at once and returns, and
   * each chunk that it did not take goes on. Once both sockets have closed,
   * nothing reaches a peer, and a later `write` rejects. A toxic behind one
   * that held a chunk or the end then gets the end with `aborted` true, and
   * not the held chunk.
   */
  readonly signal: AbortSignal;
  /**
   * Sends `chunk` to the other side. Resolves when the next stage, or the
   * socket that receives, takes it; rejects after `close`, and once both
   * sockets have closed, so await or catch each write, and stop at the first
   * that rejects. Toxiproxy's `stub.WriteOutput`.
   */
  write(chunk: Buffer): Promise<void>;
  /** Ends both sockets with a TCP reset, at once. */
  reset(): void;
  /**
   * Closes the connection behind the chunks written: the close passes each
   * later stage as an end does, and once it reaches the socket that receives
   * and that socket has flushed them, both sockets are destroyed. A later
   * stage that holds the end holds the close. Toxiproxy's `stub.Close()`.
   */
  close(): void;
}

/** A fault on one stream of each connection of a proxy (Strategy, GoF). */
export interface Toxic {
  readonly stream: Stream;
  /**
   * Reads the chunks of one stream of one connection, and writes with
   * `stub.write` the chunks that reach the other side: none, when the fault
   * drops them. Toxiproxy's `Pipe(stub)`. Its return sends the end on, or
   * the close when that ended `chunks`; a `pipe` that never returns holds
   * them. A throw of `chunks` is an error of the socket that sends; a `pipe`
   * that does not catch it ends the connection.
   */
  pipe(chunks: AsyncIterable<Buffer>, stub: ToxicStub): Promise<void>;
}
