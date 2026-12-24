import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';
import { defaultRng } from '@zukhruf/random';

import { nth } from '../nth.ts';
import { type Level, SearchSpace, SearchSpaceError } from '../space.ts';
import { lowerBound, screening } from './screening.ts';

const levels = (name: string, count: number): [Level, ...Level[]] => [
  { value: `${name}0`, source: 'test' },
  ...Array.from({ length: count - 1 }, (_, index) => ({
    value: `${name}${index + 1}`,
    source: 'test',
  })),
];

// A flat space of factors f0, f1, … with `counts` levels named f0_0, f0_1, …
const flat = (counts: readonly number[]) =>
  Object.fromEntries(
    counts.map((count, index) => [`f${index}`, levels(`f${index}_`, count)]),
  );

const repeated = (count: number, times: number) =>
  new Array<number>(times).fill(count);

// The level index of each named factor in each row, read back from the values.
const indices = (
  rows: readonly Readonly<Record<string, unknown>>[],
  names: readonly string[],
) =>
  rows.map((row) =>
    names.map((name) => Number(String(row[name]).split('_').at(-1))),
  );

// Every pair of columns holds every pair of levels equally often: an orthogonal array of strength 2.
function crossedEvenly(rows: readonly number[][], counts: readonly number[]) {
  for (let first = 0; first < counts.length; first++)
    for (let second = first + 1; second < counts.length; second++) {
      const tally = Map.groupBy(
        rows,
        (row) => nth(row, first) * nth(counts, second) + nth(row, second),
      );
      const cells = nth(counts, first) * nth(counts, second);
      if (tally.size !== cells) return false;
      for (const group of tally.values())
        if (group.length !== rows.length / cells) return false;
    }
  return true;
}

// Xu's J2 of the rows: Σ over pairs of rows of the squared count of columns in which they match.
function j2(rows: readonly number[][]) {
  let sum = 0;
  for (const [index, row] of rows.entries())
    for (const other of rows.slice(index + 1))
      sum += row.filter((level, column) => level === other[column]).length ** 2;
  return sum;
}

// Each level of each column appears equally often.
const balanced = (rows: readonly number[][], counts: readonly number[]) =>
  counts.every((count, column) => {
    const tally = Map.groupBy(rows, (row) => nth(row, column));
    return (
      tally.size === count &&
      tally.values().every((group) => group.length === rows.length / count)
    );
  });

// The rank modulo a prime of the sum-coded main-effects model matrix (an intercept, then for each
// factor of L levels, L − 1 columns of +1 for that level, −1 for the last and 0 otherwise). A full
// rank modulo a prime proves a full rank over the rationals.
function fullRank(rows: readonly number[][], counts: readonly number[]) {
  const prime = 1_000_003;
  const matrix = rows.map((row) => [
    1,
    ...counts.flatMap((count, column) =>
      Array.from({ length: count - 1 }, (_, level) =>
        row[column] === level ? 1 : row[column] === count - 1 ? prime - 1 : 0,
      ),
    ),
  ]);
  const width = nth(matrix, 0).length;
  const power = (base: number, exponent: number): number =>
    exponent === 0
      ? 1
      : exponent % 2 === 1
        ? (base * power(base, exponent - 1)) % prime
        : power((base * base) % prime, exponent / 2);
  let rank = 0;
  for (let column = 0; column < width; column++) {
    const pivot = matrix.findIndex(
      (row, index) => index >= rank && row[column] !== 0,
    );
    if (pivot === -1) continue;
    const top = nth(matrix, pivot);
    [matrix[rank], matrix[pivot]] = [top, nth(matrix, rank)];
    const inverse = power(nth(top, column), prime - 2);
    for (const [index, row] of matrix.entries()) {
      if (index === rank || row[column] === 0) continue;
      const scale = (nth(row, column) * inverse) % prime;
      for (let other = column; other < width; other++)
        row[other] =
          (((nth(row, other) - scale * nth(top, other)) % prime) + prime) %
          prime;
    }
    rank++;
  }
  return rank === width;
}

// Lekivetz (2006) Table 4.1 arrays that Xu's J2 search reaches. With the whole design searched again
// until it is an orthogonal array, each of seeds 0 to 39 gave one for every space below (measured
// 2026-12-17, ADR 0013).
void test.each(
  [
    { name: 'OA(9, 3⁴)', counts: repeated(3, 4), runs: 9 },
    { name: 'OA(12, 2¹¹)', counts: repeated(2, 11), runs: 12 },
    { name: 'OA(8, 2⁷)', counts: repeated(2, 7), runs: 8 },
    { name: 'OA(18, 3⁷2¹)', counts: [...repeated(3, 7), 2], runs: 18 },
    { name: 'OA(18, 6¹3⁶)', counts: [6, ...repeated(3, 6)], runs: 18 },
    { name: 'OA(20, 5¹2⁸)', counts: [5, ...repeated(2, 8)], runs: 20 },
    { name: 'OA(24, 4¹6¹2¹¹)', counts: [4, 6, ...repeated(2, 11)], runs: 24 },
  ],
  (row) =>
    test(`${row.name}: for every seed, the design has ${row.runs} runs, every pair of factors is crossed evenly, and its J2 is the lower bound the search stops at`, () => {
      const space = new SearchSpace(flat(row.counts));
      const names = row.counts.map((_, index) => `f${index}`);

      const designs = Array.from({ length: 10 }, (_, seed) =>
        indices(
          screening(space, { random: defaultRng(seed) }).map(
            (configuration) => configuration.values,
          ),
          names,
        ),
      );

      for (const rows of designs) {
        assert.equal(rows.length, row.runs);
        assert.ok(crossedEvenly(rows, row.counts));
        assert.equal(j2(rows), lowerBound(row.runs, row.counts));
      }
    }),
);

void test.each(
  [
    { name: '4¹6¹2¹¹', counts: [4, 6, ...repeated(2, 11)] },
    { name: '5¹2⁸', counts: [5, ...repeated(2, 8)] },
    { name: '4⁵', counts: repeated(4, 5) },
    { name: '3²2¹', counts: [3, 3, 2] },
  ],
  (row) =>
    test(`${row.name}: for every seed, each level appears equally often and the main-effects model has full rank`, () => {
      const space = new SearchSpace(flat(row.counts));
      const names = row.counts.map((_, index) => `f${index}`);

      const designs = Array.from({ length: 10 }, (_, seed) =>
        indices(
          screening(space, { random: defaultRng(seed) }).map(
            (configuration) => configuration.values,
          ),
          names,
        ),
      );

      for (const rows of designs) {
        assert.ok(balanced(rows, row.counts));
        assert.ok(fullRank(rows, row.counts));
      }
    }),
);

void test('3²2¹ needs 18 runs for an orthogonal array, more than twice its 6 parameters, so it takes 6, the smallest balanced size', () => {
  const space = new SearchSpace(flat([3, 3, 2]));

  const design = screening(space, { random: defaultRng(1) });

  assert.equal(design.length, 6);
});

void test('the same seed gives the same design, and another seed may give another', () => {
  const space = new SearchSpace(flat(repeated(2, 7)));
  const ids = (seed: number) =>
    screening(space, { random: defaultRng(seed) }).map(
      (configuration) => configuration.id,
    );

  const [first, again, other] = [ids(1), ids(1), ids(2)];

  assert.deepEqual(again, first);
  assert.notDeepEqual(other, first);
});

void test('a ban is never in the design, and at the same run size each level still appears equally often', () => {
  const space = new SearchSpace(flat(repeated(3, 4)), {
    bans: [{ when: { f0: ['f0_0'], f1: ['f1_0'] }, source: 'f0_0 with f1_0' }],
  });

  const design = screening(space, { random: defaultRng(1) });

  const rows = indices(
    design.map((configuration) => configuration.values),
    ['f0', 'f1', 'f2', 'f3'],
  );
  assert.equal(design.length, 9);
  assert.ok(rows.every(([f0, f1]) => !(f0 === 0 && f1 === 0)));
  assert.ok(balanced(rows, repeated(3, 4)));
  assert.ok(fullRank(rows, repeated(3, 4)));
});

void test('a ban that leaves no balanced array keeps the run size, and the design has no banned row and full rank', () => {
  // A balanced 8-run column pair with no row of f0_0 and f1_0 makes f1 the mirror of f0.
  const space = new SearchSpace(flat(repeated(2, 7)), {
    bans: [{ when: { f0: ['f0_0'], f1: ['f1_0'] }, source: 'f0_0 with f1_0' }],
  });
  const names = repeated(0, 7).map((_, index) => `f${index}`);

  const designs = Array.from({ length: 10 }, (_, seed) =>
    indices(
      screening(space, { random: defaultRng(seed) }).map(
        (configuration) => configuration.values,
      ),
      names,
    ),
  );

  for (const rows of designs) {
    assert.equal(rows.length, 8);
    assert.ok(rows.every(([f0, f1]) => !(f0 === 0 && f1 === 0)));
    assert.ok(fullRank(rows, repeated(2, 7)));
  }
});

void test('a ban on a grid too large to list keeps the run size, and the design has no banned row and full rank', () => {
  const space = new SearchSpace(flat(repeated(2, 14)), {
    bans: [{ when: { f0: ['f0_0'], f1: ['f1_0'] }, source: 'f0_0 with f1_0' }],
  });

  const rows = indices(
    screening(space, { random: defaultRng(1) }).map(
      (configuration) => configuration.values,
    ),
    repeated(0, 14).map((_, index) => `f${index}`),
  );

  assert.equal(rows.length, 16);
  assert.ok(rows.every(([f0, f1]) => !(f0 === 0 && f1 === 0)));
  assert.ok(fullRank(rows, repeated(2, 14)));
});

void test('under a ban that leaves no balanced array, the same seed gives the same design', () => {
  const space = new SearchSpace(flat(repeated(2, 7)), {
    bans: [{ when: { f0: ['f0_0'], f1: ['f1_0'] }, source: 'f0_0 with f1_0' }],
  });
  const ids = () =>
    screening(space, { random: defaultRng(3) }).map(
      (configuration) => configuration.id,
    );

  assert.deepEqual(ids(), ids());
});

void test.each(
  [
    { name: '2⁸', factors: 8 },
    { name: '2²⁰', factors: 20 },
  ],
  (row) =>
    test(`${row.name}: bans that make two factors always equal throw a SearchSpaceError naming both bans and both factors, before any search`, () => {
      const space = new SearchSpace(flat(repeated(2, row.factors)), {
        bans: [
          { when: { f0: ['f0_0'], f1: ['f1_1'] }, source: 'f0 low, f1 high' },
          { when: { f0: ['f0_1'], f1: ['f1_0'] }, source: 'f0 high, f1 low' },
        ],
      });
      assert.throws(
        () => screening(space, { random: defaultRng(1) }),
        (error) =>
          error instanceof SearchSpaceError &&
          error.message ===
            `The bans "f0 low, f1 high", "f0 high, f1 low" leave the main effects of "f0", "f1" inestimable: only ${row.factors} of the ${row.factors + 1} parameters can be estimated on the rows they allow, at any run size.`,
      );
    }),
);

void test('a ban on one level of one factor leaves that factor inestimable', () => {
  const space = new SearchSpace(flat(repeated(2, 3)), {
    bans: [{ when: { f2: ['f2_1'] }, source: 'no f2_1' }],
  });

  assert.throws(
    () => screening(space, { random: defaultRng(1) }),
    (error) =>
      error instanceof SearchSpaceError &&
      error.message.startsWith(
        'The ban "no f2_1" leaves the main effects of "f2" inestimable',
      ),
  );
});

void test('the inestimability error names only the factors whose effects are inestimable and the bans that name them', () => {
  const space = new SearchSpace(flat([3, 2, 2, 2]), {
    bans: [
      { when: { f0: ['f0_0'], f2: ['f2_0'] }, source: 'f0_0 with f2_0' },
      { when: { f1: ['f1_1'], f2: ['f2_0', 'f2_1'] }, source: 'no f1_1' },
    ],
  });

  assert.throws(
    () => screening(space, { random: defaultRng(1) }),
    (error) =>
      error instanceof SearchSpaceError &&
      error.message ===
        'The ban "no f1_1" leaves the main effects of "f1" inestimable: only 5 of the 6 parameters can be estimated on the rows they allow, at any run size.',
  );
});

// Pair bans f0_0 with f1_0, f1_0 with f2_0, …: one component of every factor, whose grid is 2^k.
const chained = (factors: number) =>
  repeated(0, factors - 1).map((_, index) => ({
    when: {
      [`f${index}`]: [`f${index}_0`] as const,
      [`f${index + 1}`]: [`f${index + 1}_0`] as const,
    },
    source: `f${index}_0 with f${index + 1}_0`,
  }));

void test('24 factors chained by pair bans keep the run size, and the design has no banned row and full rank', () => {
  const space = new SearchSpace(flat(repeated(2, 24)), {
    bans: chained(24),
  });

  const rows = indices(
    screening(space, { random: defaultRng(1) }).map(
      (configuration) => configuration.values,
    ),
    repeated(0, 24).map((_, index) => `f${index}`),
  );

  assert.equal(rows.length, 28);
  assert.ok(
    rows.every((row) =>
      row.slice(1).every((level, index) => level + nth(row, index) > 0),
    ),
  );
  assert.ok(fullRank(rows, repeated(2, 24)));
});

void test('bans that tie too many factors together to walk their grid throw a SearchSpaceError naming them', () => {
  const space = new SearchSpace(flat(repeated(2, 24)), {
    bans: [
      ...chained(24),
      { when: { f0: ['f0_1'], f1: ['f1_1'] }, source: 'f0_1 with f1_1' },
    ],
  });

  assert.throws(
    () => screening(space, { random: defaultRng(1) }),
    (error) =>
      error instanceof SearchSpaceError &&
      error.message.startsWith(
        'Too many factors are tied together by bans to check that their main effects can be estimated: the bans "f0_0 with f1_0", ',
      ) &&
      error.message.includes('"f0_1 with f1_1" join "f0", "f1", '),
  );
});

void test('bans that forbid every combination of their factors leave the branch out, as a ban on fixed factors does', () => {
  const space = new SearchSpace(flat(repeated(2, 3)), {
    bans: [
      { when: { f0: ['f0_0'], f1: ['f1_0', 'f1_1'] }, source: 'f0_0' },
      { when: { f0: ['f0_1'], f1: ['f1_0', 'f1_1'] }, source: 'f0_1' },
    ],
  });

  const design = screening(space, { random: defaultRng(1) });

  assert.deepEqual(design, []);
});

void test('a range screens its low and high, a continuous range included', () => {
  const space = new SearchSpace({
    timeout: { type: 'float', low: 0.5, high: 10, source: 'p99 budget' },
    batch: { type: 'int', low: 1, high: 256, log: true, source: 'vLLM' },
    workers: { type: 'int', low: 1, high: 8, source: 'cores' },
    runtime: levels('runtime', 2),
  });

  const design = screening(space, { random: defaultRng(1) });

  assert.equal(design.length, 8);
  assert.deepEqual(
    new Set(design.map((configuration) => configuration.values.timeout)),
    new Set([0.5, 10]),
  );
  assert.deepEqual(
    new Set(design.map((configuration) => configuration.values.batch)),
    new Set([1, 256]),
  );
  assert.deepEqual(
    new Set(design.map((configuration) => configuration.values.workers)),
    new Set([1, 8]),
  );
});

void test('a ban with a bound on a continuous range is never in the design', () => {
  const space = new SearchSpace(
    {
      timeout: { type: 'float', low: 0.5, high: 10, source: 'p99 budget' },
      runtime: levels('runtime', 2),
      pool: levels('pool', 2),
    },
    {
      bans: [
        {
          when: { timeout: { gt: 5 }, runtime: ['runtime0'] },
          source: 'runtime0 times out late',
        },
      ],
    },
  );

  const design = screening(space, { random: defaultRng(1) });

  assert.ok(design.length > 0);
  assert.ok(
    design.every(
      ({ values }) => !(values.timeout === 10 && values.runtime === 'runtime0'),
    ),
  );
});

void test('a conditional space is screened in each branch, in grid order, each branch at its own run size', () => {
  const space = new SearchSpace({
    kind: [
      { value: 'off', source: 'no tuning' },
      { value: 'three', source: 'test', factors: flat(repeated(3, 4)) },
      {
        value: 'two',
        source: 'test',
        factors: Object.fromEntries(
          repeated(2, 7).map((count, index) => [
            `g${index}`,
            levels(`g${index}_`, count),
          ]),
        ),
      },
    ],
  });

  const design = screening(space, { random: defaultRng(1) });

  const kinds = design.map((configuration) => configuration.values.kind);
  assert.deepEqual(kinds, [
    'off',
    ...repeated(0, 9).map(() => 'three'),
    ...repeated(0, 8).map(() => 'two'),
  ]);
  const three = design.filter(
    (configuration) => configuration.values.kind === 'three',
  );
  const two = design.filter(
    (configuration) => configuration.values.kind === 'two',
  );
  assert.ok(
    crossedEvenly(
      indices(
        three.map((configuration) => configuration.values),
        ['f0', 'f1', 'f2', 'f3'],
      ),
      repeated(3, 4),
    ),
  );
  assert.ok(
    crossedEvenly(
      indices(
        two.map((configuration) => configuration.values),
        repeated(0, 7).map((_, index) => `g${index}`),
      ),
      repeated(2, 7),
    ),
  );
});

void test('runs sets the run size of a flat space', () => {
  const space = new SearchSpace(flat(repeated(2, 7)));

  const design = screening(space, { random: defaultRng(1), runs: 16 });

  const rows = indices(
    design.map((configuration) => configuration.values),
    repeated(0, 7).map((_, index) => `f${index}`),
  );
  assert.equal(design.length, 16);
  assert.ok(crossedEvenly(rows, repeated(2, 7)));
});

void test.each(
  [
    { name: 'not a multiple of the level counts', runs: 9 },
    { name: 'fewer than the main-effect parameters', runs: 6 },
    { name: 'not a whole number', runs: 8.5 },
  ],
  (row) =>
    test(`runs ${row.name} throws a RangeError`, () => {
      const space = new SearchSpace(flat(repeated(2, 7)));

      assert.throws(
        () => screening(space, { random: defaultRng(1), runs: row.runs }),
        RangeError,
      );
    }),
);

void test('a space with branches refuses runs', () => {
  const space = new SearchSpace({
    kind: [
      { value: 'a', source: 'test', factors: flat([2, 2]) },
      { value: 'b', source: 'test', factors: { g: levels('g', 2) } },
    ],
  });

  assert.throws(
    () => screening(space, { random: defaultRng(1), runs: 4 }),
    RangeError,
  );
});
