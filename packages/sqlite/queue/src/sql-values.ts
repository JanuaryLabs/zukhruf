import { isGiven } from './is-given.ts';

export function asIso(value: Date): string {
  return value.toISOString();
}

export function parseNullableDate(
  value: string | null | undefined,
): Date | null {
  return isGiven(value) ? new Date(value) : null;
}

export function addSeconds(date: Date, seconds: number): Date {
  return new Date(date.getTime() + seconds * 1000);
}

// A timestamp column plus a seconds column, in asIso's format, so it
// compares with an asIso value as text; SQLite keeps whole milliseconds.
export function plusSecondsSql(timestamp: string, seconds: string): string {
  return `strftime('%Y-%m-%dT%H:%M:%fZ', ${timestamp}, '+' || ${seconds} || ' seconds')`;
}

// A text parameter as the oracle's driver binds it: a non-string as its
// String() (probed on PGlite: 0 as '0', false as 'false'), where node:sqlite
// would bind a number as REAL ('0.0').
export function text(value: unknown): string | null {
  const string = String(value);
  return value === null || value === undefined ? null : string;
}

export function toSqlBool(value: boolean | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }

  return value ? 1 : 0;
}
