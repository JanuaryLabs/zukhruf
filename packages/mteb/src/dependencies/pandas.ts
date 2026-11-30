// The pandas 3.1.0 behavior that codecarbon's emissions.csv depends on: a
// frame of flat column labels and rows, and its to_csv with index=False.
import { EOL } from 'node:os';

import { floatRepr } from '@zukhruf/python';

// A value of a table. NaN is a number, as in a float64 column.
export type Cell = string | number | boolean | null;

// A table: column labels and rows of values, without an index, as a pandas
// DataFrame after reset_index.
export class DataFrame {
  readonly columns: readonly Cell[];
  readonly rows: readonly (readonly Cell[])[];

  constructor(
    columns: readonly Cell[] = [],
    rows: readonly (readonly Cell[])[] = [],
  ) {
    this.columns = columns;
    this.rows = rows;
  }

  // df.to_csv(index=False): a line of the column labels, then a line for each
  // row, each ended by os.linesep. A float is its repr, a missing value is
  // empty, and a field with a comma, a quote, a carriage return or a newline
  // is quoted (csv.QUOTE_MINIMAL), its quotes doubled.
  toCsv(): string {
    return [
      this.columns,
      ...this.rows.map((row) =>
        this.columns.map((_, index) => row[index] ?? null),
      ),
    ]
      .map((cells) => `${csvRecord(cells.map(csvField))}${EOL}`)
      .join('');
  }
}

// The text that the csv writer writes for a value: na_rep "" for a missing
// value, str for the others.
function csvField(value: Cell): string {
  if (value === null || Number.isNaN(value)) return '';
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (typeof value === 'number') return floatRepr(value);
  return value;
}

// csv.writer(...).writerow(fields) with QUOTE_MINIMAL. A record of one empty
// field is "", so that it does not read back as a record of no field.
function csvRecord(fields: readonly string[]): string {
  if (fields.length === 1 && fields[0] === '') return '""';
  return fields
    .map((field) =>
      /[,"\r\n]/.test(field) ? `"${field.replaceAll('"', '""')}"` : field,
    )
    .join(',');
}
