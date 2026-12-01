import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import {
  ComparisonSpec,
  type ComparisonSpecOptions,
  NormalizedText,
  NumberWithin,
  TreeWalk,
  ValueVarsCase,
} from '../index.ts';

// The scoring category of each leaf pair that the walk gives, by its path.
const categories = (
  options: ComparisonSpecOptions,
  expected: unknown,
  answer: unknown,
) =>
  new TreeWalk(new ComparisonSpec(options))
    .compare(answer, new ValueVarsCase().from({ expected }))
    .leaves()
    .map((pair) => [
      (pair.expected ?? pair.actual).path.toString(),
      pair.category,
    ]);

void test.each(
  [
    {
      name: 'by default a pair that disagrees is partial when its two sides share a word, and incorrect when they share none, a number too',
      options: {},
      expected: { name: 'Acme Corp', code: 'AB-12', amount: 5000 },
      answer: { name: 'ACME, Inc.', code: 'XY-99', amount: 5100 },
      categories: [
        ['$.name', 'partial'],
        ['$.code', 'incorrect'],
        ['$.amount', 'incorrect'],
      ],
    },
    {
      name: 'the nearness of a field makes its pair partial, and a field it does not name keeps the default',
      options: { nearFields: { '$.offers[*].amount': new NumberWithin(200) } },
      expected: { offers: [{ amount: 5000 }], total: 5000 },
      answer: { offers: [{ amount: 5100 }], total: 5100 },
      categories: [
        ['$.offers[0].amount', 'partial'],
        ['$.total', 'incorrect'],
      ],
    },
    {
      name: 'the nearness of a field makes its pair incorrect where the default would make it partial, and a field it does not name keeps the default',
      options: { nearFields: { '$.label': new NormalizedText() } },
      expected: { label: 'Acme Corp', name: 'Acme Corp' },
      answer: { label: 'ACME, Inc.', name: 'ACME, Inc.' },
      categories: [
        ['$.label', 'incorrect'],
        ['$.name', 'partial'],
      ],
    },
    {
      name: 'the nearness of the spec replaces the default for every field that nearFields does not name',
      options: {
        near: new NumberWithin(200),
        nearFields: { '$.code': new NormalizedText() },
      },
      expected: { name: 'Acme Corp', amount: 5000, code: 'ab  12' },
      answer: { name: 'ACME, Inc.', amount: 5100, code: 'AB 12 ' },
      categories: [
        ['$.name', 'incorrect'],
        ['$.amount', 'partial'],
        ['$.code', 'partial'],
      ],
    },
    {
      name: 'a pair is correct when the comparator of its field agrees, whether its nearness agrees or not',
      options: {
        fields: {
          '$.amount': new NumberWithin(200),
          '$.name': new NormalizedText(),
        },
        nearFields: { '$.amount': new NormalizedText() },
      },
      expected: { amount: 5000, name: 'Acme  Corp' },
      answer: { amount: 5100, name: 'acme corp' },
      categories: [
        ['$.amount', 'correct'],
        ['$.name', 'correct'],
      ],
    },
    {
      name: 'a leaf of the expected side alone is missed and a leaf of the answer alone is spurious',
      options: {},
      expected: { gone: 'x' },
      answer: { extra: 'x' },
      categories: [
        ['$.gone', 'missed'],
        ['$.extra', 'spurious'],
      ],
    },
  ],
  ({ name, options, expected, answer, categories: wanted }) =>
    test(`the walk gives each leaf pair its scoring category: ${name}`, () => {
      const given = categories(options, expected, answer);

      assert.deepEqual(given, wanted);
    }),
);
