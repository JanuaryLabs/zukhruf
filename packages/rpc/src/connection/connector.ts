import type { Connection } from './connection.ts';

/**
 * Decides how a client reaches its peer, and whether it can again after
 * losing it. A connection is one-shot, so each `connect` gives a new one
 * (rpc ADR 0006).
 */
export interface Connector<Outgoing> {
  /**
   * Resolves to a new connection: `ConnectionSupervisor` refuses one that it
   * had before. Resolves to `undefined` when the peer is gone for good and
   * nothing can replace it. Rejects when this attempt failed and a later one may succeed.
   * Once `signal` aborts, rejects with its reason and leaves nothing started.
   */
  connect(signal: AbortSignal): Promise<Connection<Outgoing> | undefined>;
}
