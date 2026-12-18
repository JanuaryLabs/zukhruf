export type SqliteRow = Record<string, unknown>;

function isSqliteRow(value: unknown): value is SqliteRow {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parse(value: unknown, label: string): SqliteRow {
  if (!isSqliteRow(value)) {
    throw new Error(`Expected SQLite row for ${label}`);
  }

  return value;
}

export function readString(row: SqliteRow, column: string): string {
  const value = row[column];
  if (typeof value !== 'string') {
    throw new Error(`Expected string SQLite column: ${column}`);
  }

  return value;
}

export function readNullableString(
  row: SqliteRow,
  column: string,
): string | null {
  const value = row[column];
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new Error(`Expected nullable string SQLite column: ${column}`);
  }

  return value;
}

export function readNumber(row: SqliteRow, column: string): number {
  const value = row[column];
  if (typeof value !== 'number') {
    throw new Error(`Expected number SQLite column: ${column}`);
  }

  return value;
}

export function readNullableNumber(
  row: SqliteRow,
  column: string,
): number | null {
  const value = row[column];
  if (value === null) {
    return null;
  }
  if (typeof value !== 'number') {
    throw new Error(`Expected nullable number SQLite column: ${column}`);
  }

  return value;
}
