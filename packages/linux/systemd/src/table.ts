import type { ProgramError } from './errors.ts';

/** What each column of a row holds. A column that systemd adds later is no error. */
export type Columns<R extends object> = {
  readonly [C in keyof R]-?: (value: unknown) => value is R[C];
};

/** The rows of a table that a program of systemd prints as JSON. An error names the row and its columns and never a value, because a value can be a secret. */
export function tableRows<R extends object>(
  program: ProgramError['program'],
  stdout: string,
  columns: Columns<R>,
): readonly R[] {
  const table = parsed(program, stdout);
  if (!Array.isArray(table))
    throw new Error(`${program} gave JSON that is not a list of rows`);
  return table.map((row: unknown, index) => {
    if (!isRecord(row))
      throw new Error(`${program} gave row ${index}, which is not an object`);
    if (isRow(row, columns)) return row;
    throw new Error(
      `${program} gave row ${index}, which this package does not know: ${misfits(row, columns).join(', ')}`,
    );
  });
}

/** For a column with a fixed list of words. */
export function isWord<W extends string>(
  words: Readonly<Record<W, true>>,
  value: unknown,
): value is W {
  return typeof value === 'string' && Object.hasOwn(words, value);
}

function parsed(program: ProgramError['program'], stdout: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch {
    // The SyntaxError quotes a part of stdout, so it is not the cause.
    throw new Error(`${program} gave text that is not JSON`);
  }
}

function isRecord(row: unknown): row is Readonly<Record<string, unknown>> {
  return typeof row === 'object' && row !== null && !Array.isArray(row);
}

function isRow<R extends object>(row: object, columns: Columns<R>): row is R {
  return isRecord(row) && misfits(row, columns).length === 0;
}

function misfits<R extends object>(
  row: Readonly<Record<string, unknown>>,
  columns: Columns<R>,
): readonly string[] {
  const found: string[] = [];
  for (const name in columns) {
    if (!Object.hasOwn(row, name)) found.push(`no column ${name}`);
    else if (!columns[name](row[name]))
      found.push(`an unknown value in the column ${name}`);
  }
  return found;
}
