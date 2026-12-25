import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { HalfVector, UnitVector, Vector } from './index.ts';
import * as sqlite from './sqlite.ts';
import * as sqlserver from './sqlserver.ts';
import * as own from './vector.ts';

/** `module` is a second evaluation of `original`, so it exports the same names. */
function assertCopy<T extends object>(
  module: unknown,
  original: T,
): asserts module is T {
  if (typeof module !== 'object' || module === null)
    throw new Error('the import gave no module');
  assert.deepEqual(Object.keys(module), Object.keys(original));
}

// A module that Node loads again under another URL has classes of its own, as
// a second installed copy of the package has.
const copy: unknown = await import(
  new URL('./vector.ts?copy', import.meta.url).href
);
assertCopy(copy, own);

const refusals = [
  {
    call: 'sqlite.fromSql of the class Vector',
    run: () => sqlite.fromSql(copy.Vector, new Uint8Array(4)),
    message:
      'fromSql takes Vector, Int8Vector or BitVector of this copy of @zukhruf/vectors, not another class named Vector',
  },
  {
    call: 'sqlite.fromSql of the class Int8Vector',
    run: () => sqlite.fromSql(copy.Int8Vector, new Uint8Array(4)),
    message:
      'fromSql takes Vector, Int8Vector or BitVector of this copy of @zukhruf/vectors, not another class named Int8Vector',
  },
  {
    call: 'sqlite.fromSql of the class BitVector',
    run: () => sqlite.fromSql(copy.BitVector, new Uint8Array(4)),
    message:
      'fromSql takes Vector, Int8Vector or BitVector of this copy of @zukhruf/vectors, not another class named BitVector',
  },
  {
    call: 'sqlserver.fromSql of the class Vector',
    run: () => sqlserver.fromSql(copy.Vector, '[0.5]'),
    message:
      'fromSql takes Vector or HalfVector of this copy of @zukhruf/vectors, not another class named Vector',
  },
  {
    call: 'sqlserver.fromSql of the class HalfVector',
    run: () => sqlserver.fromSql(copy.HalfVector, '[0.5]'),
    message:
      'fromSql takes Vector or HalfVector of this copy of @zukhruf/vectors, not another class named HalfVector',
  },
  {
    call: 'sqlType of the class Vector',
    run: () => sqlserver.sqlType(copy.Vector, 3),
    message:
      'sqlType takes Vector or HalfVector of this copy of @zukhruf/vectors, not another class named Vector',
  },
  {
    call: 'sqlType of the class HalfVector',
    run: () => sqlserver.sqlType(copy.HalfVector, 3),
    message:
      'sqlType takes Vector or HalfVector of this copy of @zukhruf/vectors, not another class named HalfVector',
  },
  {
    call: 'sqlType of a Vector',
    run: () => sqlserver.sqlType(copy.Vector.from([0.5])),
    message:
      'sqlType takes Vector or HalfVector of this copy of @zukhruf/vectors, not another class named Vector',
  },
  {
    call: 'sqlType of a HalfVector',
    run: () => sqlserver.sqlType(copy.HalfVector.from([0.5])),
    message:
      'sqlType takes Vector or HalfVector of this copy of @zukhruf/vectors, not another class named HalfVector',
  },
];

void test.each(refusals, ({ call, run, message }) =>
  test(`${call} that a second copy of the package made is a TypeError`, () => {
    // Act and Assert
    assert.throws(run, { name: 'TypeError', message });
  }),
);

void test.each(
  [
    {
      call: 'sqlite.fromSql(UnitVector, …)',
      read: () => sqlite.fromSql(UnitVector, sqlite.toSql(Vector.from([0.5]))),
      type: Vector,
    },
    {
      call: 'sqlserver.fromSql(Vector, …)',
      read: () => sqlserver.fromSql(Vector, '[0.5]'),
      type: Vector,
    },
    {
      call: 'sqlserver.fromSql(UnitVector, …)',
      read: () => sqlserver.fromSql(UnitVector, '[0.5]'),
      type: Vector,
    },
    {
      call: 'sqlserver.fromSql(HalfVector, …)',
      read: () => sqlserver.fromSql(HalfVector, '[0.5]'),
      type: HalfVector,
    },
  ],
  ({ call, read, type }) =>
    test(`${call} reads a ${type.name}`, () => {
      // Act
      const vector = read();

      // Assert
      assert.ok(vector instanceof type);
      assert.deepEqual([...vector.values], [0.5]);
    }),
);

void test.each(
  [
    {
      given: 'the class Vector',
      type: () => sqlserver.sqlType(Vector, 2),
      expected: 'VECTOR(2)',
    },
    {
      given: 'the class UnitVector',
      type: () => sqlserver.sqlType(UnitVector, 2),
      expected: 'VECTOR(2)',
    },
    {
      given: 'the class HalfVector',
      type: () => sqlserver.sqlType(HalfVector, 2),
      expected: 'VECTOR(2, float16)',
    },
    {
      given: 'a Vector',
      type: () => sqlserver.sqlType(Vector.from([3, 4])),
      expected: 'VECTOR(2)',
    },
    {
      given: 'a UnitVector',
      type: () => sqlserver.sqlType(UnitVector.normalize(Vector.from([3, 4]))),
      expected: 'VECTOR(2)',
    },
    {
      given: 'a HalfVector',
      type: () => sqlserver.sqlType(HalfVector.from([3, 4])),
      expected: 'VECTOR(2, float16)',
    },
  ],
  ({ given, type, expected }) =>
    test(`sqlType of ${given} is ${expected}`, () => {
      // Act and Assert
      assert.equal(type(), expected);
    }),
);
