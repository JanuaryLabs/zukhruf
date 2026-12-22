// The SQLite result codes that zukhruf and its hosts read, by their names in SQLite
// (https://www.sqlite.org/rescode.html). A primary code fits in the low byte;
// an extended code keeps its primary code in that byte.
export const SQLITE_ERROR = 1;
export const SQLITE_BUSY = 5;
export const SQLITE_READONLY = 8;
export const SQLITE_CANTOPEN = 14;
export const SQLITE_CONSTRAINT = 19;
/**
 * A value that is no integer reached an INTEGER PRIMARY KEY, the alias of the
 * rowid, which refuses it with this code even in a STRICT table, not with
 * {@link SQLITE_CONSTRAINT_DATATYPE}.
 */
export const SQLITE_MISMATCH = 20;
export const SQLITE_NOTADB = 26;
export const SQLITE_CONSTRAINT_CHECK = 275;
export const SQLITE_CONSTRAINT_FOREIGNKEY = 787;
export const SQLITE_CONSTRAINT_NOTNULL = 1299;
export const SQLITE_READONLY_DIRECTORY = 1544;
/**
 * A trigger refused the write, through RAISE or a foreign key's RESTRICT
 * action, which SQLite runs as a trigger: a DELETE of a parent row that an
 * ON DELETE RESTRICT key still references fails with this code, not
 * {@link SQLITE_CONSTRAINT_FOREIGNKEY}.
 */
export const SQLITE_CONSTRAINT_TRIGGER = 1811;
export const SQLITE_CONSTRAINT_UNIQUE = 2067;
/** A STRICT table refused a value of the wrong type for its column. */
export const SQLITE_CONSTRAINT_DATATYPE = 3091;

/**
 * The result code of a SQLite error in its two parts, as go-sqlite3 names
 * them: `code` is the primary code, the same for each variant (`SQLITE_BUSY`),
 * and `extendedCode` names the variant (`SQLITE_CONSTRAINT_NOTNULL`).
 */
export interface SqliteResultCode {
  readonly code: number;
  readonly extendedCode: number;
}

/**
 * The result code of an error that node:sqlite threw, else undefined.
 * node:sqlite puts the extended result code on the error's `errcode`.
 */
export function sqliteResultCode(error: unknown): SqliteResultCode | undefined {
  if (
    !Error.isError(error) ||
    !('errcode' in error) ||
    typeof error.errcode !== 'number'
  ) {
    return undefined;
  }
  return { code: error.errcode & 0xff, extendedCode: error.errcode };
}
