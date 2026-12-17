import type { CheckpointKey, Json, StoredValue } from './checkpoint.ts';
import { CorruptCheckpointError } from './errors.ts';

/** One row that a driver read, by column name. */
export type Row = Readonly<Record<string, unknown>>;

/**
 * The integer of a column: node:sqlite gives a number or a bigint, pg gives a
 * bigint column as text, and mssql gives it as text too.
 */
export function integer(
  key: CheckpointKey,
  row: Row | undefined,
  column: string,
): bigint {
  const cell = row?.[column];
  if (typeof cell === 'number' && Number.isInteger(cell)) return BigInt(cell);
  if (typeof cell === 'bigint') return cell;
  if (typeof cell === 'string' && /^-?\d+$/.test(cell)) return BigInt(cell);
  throw new CorruptCheckpointError(key, `${column} is not an integer`);
}

export function text(key: CheckpointKey, row: Row, column: string): string {
  const cell = row[column];
  if (typeof cell === 'string') return cell;
  throw new CorruptCheckpointError(key, `${column} is not text`);
}

export function json(key: CheckpointKey, row: Row, column: string): Json {
  const source = text(key, row, column);
  try {
    return toJson(JSON.parse(source));
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new CorruptCheckpointError(key, `${column} is not JSON`);
    throw error;
  }
}

/** The value of a map state row: its `version` and `value` columns. */
export function value(key: CheckpointKey, row: Row): StoredValue {
  return {
    version: Number(integer(key, row, 'version')),
    json: json(key, row, 'value'),
  };
}

/**
 * The name of a map state key: its `key` column keeps JSON text. A lone
 * surrogate would reach SQLite as U+FFFD and Postgres text refuses a NUL
 * byte; JSON escapes both.
 */
export function named(key: CheckpointKey, row: Row): string {
  const name = json(key, row, 'key');
  if (typeof name === 'string') return name;
  throw new CorruptCheckpointError(key, 'key is not a JSON string');
}

/** JSON.parse gives only JSON values; this gives them their type. */
function toJson(parsed: unknown): Json {
  if (
    parsed === null ||
    typeof parsed === 'boolean' ||
    typeof parsed === 'number' ||
    typeof parsed === 'string'
  )
    return parsed;
  if (Array.isArray(parsed)) return parsed.map(toJson);
  if (typeof parsed === 'object')
    return Object.fromEntries(
      Object.entries(parsed).map(([name, item]) => [name, toJson(item)]),
    );
  throw new TypeError(`JSON.parse gave ${typeof parsed}`);
}
