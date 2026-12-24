import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { nth } from '../nth.ts';
import type { Scalar } from '../space.ts';
import { type Ban, type Column, cover } from './covering-array-core.ts';

type Row = Record<string, Scalar>;
type Model = { columns: Column[]; bans: Ban[] };

const columnValues = (column: Column) =>
  'parent' in column
    ? [...new Set(column.branches.flatMap((branch) => branch.values))]
    : [...column.values];

// The oracle: a conditional column is present exactly when a branch names its parent's value, and then holds a value every such branch allows.
const fitsParents = (columns: readonly Column[], row: Row) =>
  columns.every((column) => {
    if (!('parent' in column)) return row[column.name] !== undefined;
    const parentValue = row[column.parent];
    const branches = column.branches.filter(
      (branch) =>
        parentValue !== undefined && branch.parentValues.includes(parentValue),
    );
    const value = row[column.name];
    if (branches.length === 0) return value === undefined;
    return (
      value !== undefined &&
      branches.every((branch) => branch.values.includes(value))
    );
  });

const banned = (bans: readonly Ban[], row: Row) =>
  bans.some((ban) =>
    Object.entries(ban.when).every(([name, clause]) => {
      const value = row[name];
      if (value === undefined) return false;
      if ('includes' in clause) return clause.includes(value);
      if (typeof value !== 'number') return false;
      return (
        (clause.gt === undefined || value > clause.gt) &&
        (clause.gte === undefined || value >= clause.gte) &&
        (clause.lt === undefined || value < clause.lt) &&
        (clause.lte === undefined || value <= clause.lte)
      );
    }),
  );

const legal = (columns: readonly Column[], bans: readonly Ban[], row: Row) =>
  fitsParents(columns, row) && !banned(bans, row);

const legalRows = (columns: readonly Column[], bans: readonly Ban[]) => {
  const rows: Row[] = [];
  const walk = (index: number, row: Row) => {
    if (index === columns.length) {
      if (legal(columns, bans, row)) rows.push(row);
      return;
    }
    const column = nth(columns, index);
    if ('parent' in column) walk(index + 1, row);
    for (const value of columnValues(column))
      walk(index + 1, { ...row, [column.name]: value });
  };
  walk(0, {});
  return rows;
};

// Every t-way combination a row holds; an absent column counts as a value of its own.
const rowTuples = (columns: readonly Column[], row: Row, strength: number) => {
  const tuples: string[] = [];
  const pick = (start: number, chosen: string[]) => {
    if (chosen.length === strength) {
      tuples.push(
        chosen
          .map((name) => `${name}=${JSON.stringify(row[name] ?? null)}`)
          .join('|'),
      );
      return;
    }
    for (let index = start; index < columns.length; index++)
      pick(index + 1, [...chosen, nth(columns, index).name]);
  };
  pick(0, []);
  return tuples;
};

const audit = (
  columns: readonly Column[],
  bans: readonly Ban[],
  strength: number,
) => {
  const grid = legalRows(columns, bans);
  const rows = cover(columns, bans, strength);
  const covered = new Set(
    rows.flatMap((row) => rowTuples(columns, row, strength)),
  );
  const missing = [
    ...new Set(
      grid.flatMap((row) => rowTuples(columns, row, strength)),
    ).difference(covered),
  ];
  return {
    rows,
    grid,
    illegal: rows.filter((row) => !legal(columns, bans, row)),
    missing,
  };
};

const tokenshare = (): Model => ({
  columns: [
    { name: 'toxic', values: ['none', 'latency', 'reset', 'limit', 'timeout'] },
    {
      name: 'stream',
      parent: 'toxic',
      branches: [
        {
          parentValues: ['latency', 'reset', 'limit', 'timeout'],
          values: ['upstream', 'downstream'],
        },
      ],
    },
    {
      name: 'ms',
      parent: 'toxic',
      branches: [{ parentValues: ['latency'], values: [100, 1000] }],
    },
    {
      name: 'bytes',
      parent: 'toxic',
      branches: [{ parentValues: ['limit'], values: [0, 2] }],
    },
    { name: 'reply', values: ['ok', 'error'] },
    { name: 'lenders', values: [1, 2] },
    { name: 'credit', values: ['some', 'none'] },
    { name: 'peer', values: ['alive', 'gone'] },
  ],
  bans: [{ when: { credit: ['none'], reply: ['error'] } }],
});

const readme = (): Model => ({
  columns: [
    { name: 'reranker', values: ['off', 'minilm-l6'] },
    {
      name: 'depth',
      parent: 'reranker',
      branches: [{ parentValues: ['minilm-l6'], values: [40, 100] }],
    },
    { name: 'rrfK', values: [60, 2] },
  ],
  bans: [],
});

// Two levels of `index` each own a factor named `m`, with levels of their own (ADR 0002); the ban reaches into one branch.
const sameName = (): Model => ({
  columns: [
    { name: 'index', values: ['flat', 'hnsw', 'ivf'] },
    {
      name: 'm',
      parent: 'index',
      branches: [
        { parentValues: ['hnsw'], values: [16, 32] },
        { parentValues: ['ivf'], values: [32, 64, 128] },
      ],
    },
    { name: 'batch', values: [8, 64] },
    { name: 'quantize', values: [true, false] },
  ],
  bans: [{ when: { m: { gte: 64 }, quantize: [true] } }],
});

void test.each(
  (['tokenshare', 'readme', 'sameName'] as const).flatMap((name) =>
    [1, 2, 3].map((strength) => ({ name, strength })),
  ),
  (row) =>
    test(`the ${row.name} model at strength ${row.strength} has no illegal row and misses no legal combination`, () => {
      const { columns, bans } = { tokenshare, readme, sameName }[row.name]();

      const { rows, grid, illegal, missing } = audit(
        columns,
        bans,
        row.strength,
      );

      assert.deepEqual(illegal, []);
      assert.deepEqual(missing, []);
      assert.ok(
        rows.length <= grid.length,
        `${rows.length} rows, grid ${grid.length}`,
      );
    }),
);

void test('the tokenshare model gives the 15 rows ADR 0009 measured at strength 2', () => {
  const { columns, bans } = tokenshare();

  const rows = cover(columns, bans, 2);

  assert.equal(rows.length, 15);
});

void test('the same columns, bans and strength give the same rows', () => {
  const first = tokenshare();
  const second = tokenshare();

  const rows = cover(first.columns, first.bans, 3);

  assert.deepEqual(rows, cover(second.columns, second.bans, 3));
});

void test('a row leaves out a conditional column whose parent does not own it', () => {
  const { columns, bans } = readme();

  const rows = cover(columns, bans, 2);

  for (const row of rows)
    assert.equal('depth' in row, row['reranker'] === 'minilm-l6');
});

void test('a column name with a dot is a name, not a path', () => {
  const columns: Column[] = [
    { name: 'retriever.k', values: [5, 10] },
    { name: 'rrfK', values: [60, 2] },
  ];
  const bans: Ban[] = [{ when: { 'retriever.k': [10] } }];

  const { rows, illegal, missing } = audit(columns, bans, 2);

  assert.deepEqual(illegal, []);
  assert.deepEqual(missing, []);
  assert.ok(rows.every((row) => row['retriever.k'] === 5));
});

void test.each(
  [
    { name: '0', strength: 0 },
    { name: '1.5', strength: 1.5 },
    { name: 'NaN', strength: Number.NaN },
    { name: 'above the number of columns', strength: 4 },
  ],
  (row) =>
    test(`a strength of ${row.name} throws RangeError`, () => {
      const { columns, bans } = readme();

      assert.throws(() => cover(columns, bans, row.strength), RangeError);
    }),
);

void test('a ban that removes the row covering a pair leaves that pair covered by another legal row', () => {
  const columns: Column[] = [
    { name: 'a', values: ['x', 'y'] },
    { name: 'b', values: [1, 2] },
    { name: 'c', values: ['p', 'q'] },
  ];
  const removed = nth(cover(columns, [], 2), 0);
  const bans: Ban[] = [
    {
      when: Object.fromEntries(
        Object.entries(removed).map(([name, value]) => [name, [value]]),
      ),
    },
  ];

  const { rows, illegal, missing } = audit(columns, bans, 2);

  assert.deepEqual(illegal, []);
  assert.deepEqual(missing, []);
  assert.ok(
    rows.some((row) => row['a'] === removed['a'] && row['b'] === removed['b']),
  );
});
