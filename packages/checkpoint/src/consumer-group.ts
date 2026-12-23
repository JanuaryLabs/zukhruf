import { type CheckpointStore, verbs } from './checkpoint-store.ts';
import type {
  CheckpointKey,
  CheckpointSummary,
  Format,
  StoredCheckpoint,
  StreamPartition,
} from './checkpoint.ts';
import type { Checkpoints } from './checkpoints.ts';
import type { Engine, Write } from './engines.ts';
import { IncompatibleCheckpointError } from './errors.ts';
import { PartitionContext } from './partition-context.ts';

/**
 * One reader of a stream, by name, as Kafka's `group.id` (ADR 0003). It claims
 * partitions, and it lists and resets their checkpoints.
 */
export class ConsumerGroup<in out E extends Engine> {
  readonly name: string;
  readonly #store: CheckpointStore<E>;
  readonly #checkpoints: Checkpoints<E>;

  constructor(name: string, store: CheckpointStore<E>) {
    this.name = name;
    this.#store = store;
    this.#checkpoints = verbs(store);
  }

  /**
   * Takes the partition with a new epoch, which fences each older claim, and
   * reads its checkpoint (ADRs 0005 and 0008).
   */
  async claim<P>(
    partition: StreamPartition,
    format: Format<P>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<PartitionContext<P, E>> {
    options?.signal?.throwIfAborted();
    const key: CheckpointKey = {
      consumerGroup: this.name,
      stream: partition.stream,
      partition: partition.partition,
    };
    const epoch = await this.#checkpoints.claim(key, options);
    const stored = await this.#checkpoints.read(key, options);
    return new PartitionContext(
      this.#store,
      key,
      epoch,
      format,
      stored === undefined
        ? undefined
        : {
            position: decode(key, format, stored),
            checkpointId: stored.checkpointId,
          },
    );
  }

  /** The partitions of this group that have a checkpoint (ADR 0009). */
  async *list(options?: {
    readonly signal?: AbortSignal;
    readonly stream?: string;
  }): AsyncIterable<CheckpointSummary> {
    options?.signal?.throwIfAborted();
    yield* this.#checkpoints.list(this.name, options);
  }

  /**
   * Removes the checkpoint and the map states of one partition, or of each
   * partition of a stream, and fences their live owners (ADR 0009). With
   * `write`, the store runs it in the same transaction, after it raises the
   * epochs, also when there is no checkpoint to remove (ADR 0023).
   */
  async reset(
    target: { readonly stream: string; readonly partition?: string },
    options?: { readonly signal?: AbortSignal; readonly write?: Write<E> },
  ): Promise<void> {
    options?.signal?.throwIfAborted();
    await this.#checkpoints.reset(this.name, target, options);
  }
}

function decode<P>(
  key: CheckpointKey,
  format: Format<P>,
  stored: StoredCheckpoint,
): P {
  try {
    return format.decode(stored.version, stored.json);
  } catch (cause) {
    throw new IncompatibleCheckpointError(key, stored.version, cause);
  }
}
