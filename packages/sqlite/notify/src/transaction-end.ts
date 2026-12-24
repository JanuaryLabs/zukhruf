import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import type { DatabaseSync } from 'node:sqlite';

// Node.js publishes here inside the call that ran the statement, after each
// statement that a connection finished. It costs nothing while nobody
// subscribes.
const STATEMENT_FINISHED = 'sqlite.db.query';

/** The end of the transaction that a connection is in, whoever ends it: `node:sqlite` has no hook for a commit (ADR 0019). */
export class TransactionEnd {
  readonly #connection: DatabaseSync;
  readonly #ended: () => void;

  constructor(connection: DatabaseSync, ended: () => void) {
    this.#connection = connection;
    this.#ended = ended;
  }

  /** In a transaction: calls `ended` once, before the call that commits it or rolls it back returns. */
  watch(): void {
    subscribe(STATEMENT_FINISHED, this.#finished);
  }

  stop(): void {
    unsubscribe(STATEMENT_FINISHED, this.#finished);
  }

  // The statement can be of any connection of the thread: this one says
  // itself whether its transaction is still open.
  readonly #finished = (): void => {
    if (this.#isOpen()) return;
    this.stop();
    this.#ended();
  };

  // A closed connection throws at isTransaction; its close rolled back.
  #isOpen(): boolean {
    return this.#connection.isOpen && this.#connection.isTransaction;
  }
}
