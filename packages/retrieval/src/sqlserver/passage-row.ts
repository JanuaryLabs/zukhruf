import type { Metadata, StoredPassage } from '../passage.ts';

const passageColumns = new Set(['id', 'source', 'seq', 'start', 'end', 'text']);

/**
 * The SQL of one cell that holds the row of the passages `p` as JSON text.
 * One cell keeps every column of the passages under its own name, whatever
 * cells the search adds beside it. A `BIT` is `true` or `false`, a
 * `DATETIME2` ISO text, and NULL `null`.
 */
export const passageJson =
  '(SELECT p.* FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES)';

/**
 * The passage of a cell that `passageJson` gave. A metadata column is any
 * other column of the passages, under its own name, and the store's
 * `metadata` reads the metadata of the passage from them (ADR 0015).
 */
export function passage<M extends Metadata>(
  cell: unknown,
  metadata: (columns: Metadata) => M,
): StoredPassage<M> {
  const row: unknown = JSON.parse(String(cell));
  if (typeof row !== 'object' || row === null)
    throw new TypeError(`A passage cell is a JSON object, not ${String(cell)}`);
  const columns = new Map<string, unknown>(Object.entries(row));
  return {
    id: String(columns.get('id')),
    text: String(columns.get('text')),
    source: String(columns.get('source')),
    seq: Number(columns.get('seq')),
    start: Number(columns.get('start')),
    end: Number(columns.get('end')),
    metadata: metadata(
      Object.fromEntries(
        [...columns].filter(([name]) => !passageColumns.has(name)),
      ),
    ),
  };
}
