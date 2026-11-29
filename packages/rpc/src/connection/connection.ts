import type { EventEmitter } from 'node:events';

export interface ConnectionEvents {
  /** Unchecked: the protocol owner that listens checks each message before it reads it. */
  message: [message: unknown];
  /**
   * Emitted once, when the peer is gone, with why when the channel tells: the
   * error that ended the peer, or the end that the channel reports, such as
   * the exit code of a worker thread. `undefined` when the channel tells no
   * reason (rpc ADR 0007).
   */
  close: [reason?: unknown];
}

/**
 * A message channel to one peer. Adapters wrap IPC channels and sockets.
 * Subscribe in the task that receives the connection: a message that arrives
 * while nobody listens is not kept.
 *
 * A connection is one-shot: it lasts from its making to its loss or to its
 * `close()`, and nothing opens it again. A replacement is another connection,
 * which a `Connector` makes (rpc ADR 0006).
 */
export interface Connection<Outgoing> extends EventEmitter<ConnectionEvents> {
  /**
   * Serializes `message` at once. A message that the channel cannot carry,
   * such as a value that the structured clone refuses, throws the channel's
   * own error here: nothing is sent, and the connection stays open, as
   * `postMessage` does. The promise rejects only when the message cannot
   * reach the peer because the connection is closed, with
   * `ConnectionClosedError` (rpc ADR 0005).
   */
  send(message: Outgoing): Promise<void>;
  /** Keeps the process alive while its owner waits for a message. */
  ref(): void;
  /** Lets the process exit; messages and closure are still reported while it runs. */
  unref(): void;
  /**
   * Resolves once this end let the connection go, for good: from then on,
   * `send` rejects with `ConnectionClosedError` and sends nothing, no message
   * is emitted, and `ref` does nothing.
   */
  close(): Promise<void>;
}
