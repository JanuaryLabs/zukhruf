import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { QrelsVarsCase } from './index.ts';

void test.each(
  [
    {
      name: 'vars.expected is missing',
      vars: {},
      message: /vars\.expected is the qrels of the query.* not undefined$/,
    },
    {
      name: 'vars.expected is null',
      vars: { expected: null },
      message: /vars\.expected is the qrels of the query.* not null$/,
    },
    {
      name: 'vars.expected is text',
      vars: { expected: 'd1' },
      message: /vars\.expected is the qrels of the query.* not "d1"$/,
    },
    {
      name: 'vars.expected is a list',
      vars: { expected: ['d1'] },
      message: /vars\.expected is the qrels of the query.* not \["d1"\]$/,
    },
    {
      name: 'a grade is not a whole number',
      vars: { expected: { d1: 1, d2: 1.5 } },
      message: /^The grade of "d2" is a whole number, not 1\.5$/,
    },
    {
      name: 'a grade is text',
      vars: { expected: { d1: '2' } },
      message: /^The grade of "d1" is a whole number, not "2"$/,
    },
    {
      name: 'vars.weight is not a number',
      vars: { expected: {}, weight: '2' },
      message: /^vars\.weight is a number, not "2"$/,
    },
  ],
  ({ name, vars, message }) =>
    test(`QrelsVarsCase refuses a test with a TypeError that names the problem when ${name}`, () => {
      assert.throws(
        () => new QrelsVarsCase().from(vars),
        (error: unknown) =>
          error instanceof TypeError && message.test(error.message),
      );
    }),
);

test('QrelsVarsCase reads the qrels and the weight of a test, and a test without a weight weighs 1', () => {
  const cases = new QrelsVarsCase();

  const read = [
    cases.from({ expected: { d1: 2, d2: 0, d3: -1 } }),
    cases.from({ expected: {}, weight: 3 }),
  ];

  assert.deepEqual(
    read.map(({ expected, weight }) => [[...expected], weight]),
    [
      [
        [
          ['d1', 2],
          ['d2', 0],
          ['d3', -1],
        ],
        1,
      ],
      [[], 3],
    ],
  );
});
