import { hash } from 'node:crypto';

import type { CheckpointKey } from '../checkpoint.ts';

// An index entry of Postgres holds about 2700 bytes and an index key of SQL
// Server 900, so their drivers key each row by the SHA-256 of its names and
// keep the names in columns that no index holds (ADR 0019).

/**
 * The hash of the JSON text of a value. UTF-8 replaces a lone surrogate, so
 * the hash of the raw text would give a name with one the hash of the name
 * with U+FFFD in its place; JSON escapes the surrogate.
 */
function sha256OfJson(value: unknown): Buffer {
  return hash('sha256', JSON.stringify(value), 'buffer');
}

/** The hash of a map state name or of a map state key. */
export function digest(name: string): Buffer {
  return sha256OfJson(name);
}

export function checkpointId(key: CheckpointKey): Buffer {
  return sha256OfJson([key.consumerGroup, key.stream, key.partition]);
}

export function groupId(consumerGroup: string): Buffer {
  return sha256OfJson([consumerGroup]);
}

export function streamId(consumerGroup: string, stream: string): Buffer {
  return sha256OfJson([consumerGroup, stream]);
}

/** The id of one partition of a reset, or null for each partition of the stream. */
export function resetId(
  consumerGroup: string,
  target: { readonly stream: string; readonly partition?: string },
): Buffer | null {
  return target.partition === undefined
    ? null
    : checkpointId({
        consumerGroup,
        stream: target.stream,
        partition: target.partition,
      });
}
