import { Checkpoints } from './checkpoints.ts';
import type { Engine, Engines } from './engines.ts';

// ConsumerGroup, PartitionContext and MapState reach the verbs of a store
// through the bridge, which the class fills in its static block, so that a
// host cannot claim or commit past a consumer group (ADR 0018).
const bridge: {
  checkpoints: <E extends Engine>(store: CheckpointStore<E>) => Checkpoints<E>;
} = {
  checkpoints: () => {
    throw new Error('checkpoint: the CheckpointStore class has not loaded');
  },
};

/**
 * Where checkpoints are kept: the two tables of the package in a database
 * that the host built (ADR 0018). `E` is the engine of the database, which
 * types the `write` of a commit. The store runs no query until a consumer
 * group's first operation, which provisions the tables with rows 'keep'
 * (ADR 0021).
 *
 * `E` is invariant: no member of the class names it, so TypeScript would
 * measure the class as fitting every engine, and a store of SQLite would pass
 * where a store of Postgres, whose write gets a `PostgresDatabase`, is due.
 */
export class CheckpointStore<in out E extends Engine> {
  readonly #checkpoints: Checkpoints<E>;

  constructor(database: Engines[E] & { readonly engine: E }) {
    this.#checkpoints = new Checkpoints<E>(database);
  }

  static {
    bridge.checkpoints = (store) => store.#checkpoints;
  }
}

/** The verbs of the store, for the classes of this package only. */
export function verbs<E extends Engine>(
  store: CheckpointStore<E>,
): Checkpoints<E> {
  return bridge.checkpoints(store);
}
