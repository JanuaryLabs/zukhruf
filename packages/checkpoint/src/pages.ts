import type { CheckpointKey } from './checkpoint.ts';
import { CorruptCheckpointError } from './errors.ts';
import type { Row } from './rows.ts';

// The bound of one page that the scan of the Postgres and SQL Server stores
// reads. Each page is a round trip, and the scan reads the pages in sequence,
// so over a link the page count sets the time: on a link of 38 ms and
// 60 Mbit/s, a state of 2,176,151 rows took 150 s in pages of 1000 rows and
// 70 s in pages of 20,000, and pages of 50,000 gained no more (ADR 0017).

// 20,000 rows: past it, a page of small values waits on the link, not on
// the round trip.
export const PAGE_ROWS = 20_000;

// 4 MiB of key and value text: a row count alone lets a page of large
// values grow without limit, so a page also ends after the row that brings
// its text to 4 MiB, as a batch of a commit does (ADR 0015). The heap holds
// one page.
export const PAGE_BYTES = 4 * 1024 * 1024;

/**
 * A page that PAGE_BYTES did not end and that holds fewer rows than
 * PAGE_ROWS is the last.
 */
export function lastPage(rows: readonly Row[], bytes: number): boolean {
  return rows.length < PAGE_ROWS && bytes < PAGE_BYTES;
}

/** The hash in `column` of the last row, after which the next page starts. */
export function cursor(
  key: CheckpointKey,
  rows: readonly Row[],
  column: string,
): Buffer {
  const last = rows.at(-1)?.[column];
  // A read that stopped here would read the rows after it as gone.
  if (!Buffer.isBuffer(last))
    throw new CorruptCheckpointError(key, `${column} is not bytes`);
  return last;
}
