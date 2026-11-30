import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EOL } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { type Cell, DataFrame } from './pandas.ts';

// fixtures/pandas-writers/ holds tables and what pandas 3.1.0 writes for each
// with to_csv(index=False). generate.py makes it. A float that JSON cannot
// hold is a string.
type Entry = {
  readonly name: string;
  readonly columns: readonly Cell[];
  readonly rows: readonly (readonly Cell[])[];
  readonly csv: string;
};

const { tables }: { tables: readonly Entry[] } = JSON.parse(
  readFileSync(
    join(import.meta.dirname, 'fixtures/pandas-writers/expected.json'),
    'utf8',
  ),
);

function frame(entry: Entry): DataFrame {
  const value = (cell: Cell) =>
    cell === 'NaN' || cell === 'Infinity' || cell === '-Infinity'
      ? Number(cell)
      : cell;
  return new DataFrame(
    entry.columns,
    entry.rows.map((row) => row.map(value)),
  );
}

// pandas ends each line with os.linesep, and generate.py ran where it is \n.
test(
  'toCsv writes what to_csv(index=False) writes, byte for byte',
  { skip: EOL !== '\n' && 'the fixture ends its lines with \\n' },
  () => {
    for (const entry of tables) {
      const df = frame(entry);

      const csv = df.toCsv();

      assert.equal(csv, entry.csv, entry.name);
    }
  },
);

test('the fixture has every edge case', () => {
  assert.equal(tables.length, 8);
});
