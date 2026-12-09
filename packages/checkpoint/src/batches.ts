// The bound of one statement of a commit (ADR 0015). A row count alone lets a
// batch of large values grow without limit, and a byte count alone lets a
// batch of small values hold rows past what one statement needs, so a batch
// ends at whichever comes first.

// 1000 rows: the page of each read of the stores. Past it, a Postgres commit
// of small values gains little; see ADR 0015 for the measure.
const ROWS = 1000;

// 4 MiB of encoded values: 1000 values of 4 KiB fill it, and a larger batch
// gained nothing on Postgres. A driver holds a few copies of a batch (the
// JSON texts, the escaped literal of an array or a JSON parameter), and SQL
// Server sends nvarchar as UTF-16, twice the bytes.
const BYTES = 4 * 1024 * 1024;

/**
 * Encodes the items one at a time and gives them in batches of at most 1000
 * rows. A batch also ends once its rows hold 4 MiB, so a row larger than that
 * is a batch of its own. Only the rows of one batch are encoded at a time.
 */
export function* batches<T, R>(
  items: Iterable<T>,
  encode: (item: T) => R,
  bytes: (row: R) => number,
): Generator<R[]> {
  let batch: R[] = [];
  let size = 0;
  for (const item of items) {
    const row = encode(item);
    batch.push(row);
    size += bytes(row);
    if (batch.length === ROWS || size >= BYTES) {
      yield batch;
      batch = [];
      size = 0;
    }
  }
  if (batch.length > 0) yield batch;
}
