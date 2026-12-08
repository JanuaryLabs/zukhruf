import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { QrelsCase, RankingComparer } from './index.ts';

void test.each(
  [
    { form: 'a list of ids', answer: ['d1', 'd2', 'd1'] },
    {
      form: 'a list of scored ids',
      answer: [
        { id: 'd1', score: 0.9 },
        { id: 'd2', score: 0.5 },
        { id: 'd1', score: 0.1 },
      ],
    },
    { form: 'the JSON text of a list of ids', answer: '["d1", "d2", "d1"]' },
  ],
  ({ form, answer }) =>
    test(`a ranked list that holds a document twice is refused, as trec_eval refuses it, in ${form}`, () => {
      const testCase = new QrelsCase({
        expected: new Map([['d1', 1]]),
        weight: 1,
      });

      assert.throws(
        () => new RankingComparer().compare(answer, testCase),
        (error: unknown) =>
          error instanceof RangeError && error.message.endsWith('Twice: d1'),
      );
    }),
);

void test.each(
  [
    { form: 'text that is not JSON', answer: 'd1, d2', shown: '"d1, d2"' },
    { form: 'an object', answer: { id: 'd1' }, shown: '{"id":"d1"}' },
    { form: 'a number', answer: 3, shown: '3' },
    {
      form: 'a list that mixes ids and scored ids',
      answer: ['d1', { id: 'd2', score: 1 }],
      shown: '["d1",{"id":"d2","score":1}]',
    },
    {
      form: 'a scored id whose score is NaN',
      answer: [{ id: 'd1', score: Number.NaN }],
      shown: '[{"id":"d1","score":null}]',
    },
    {
      form: 'a scored id whose score is Infinity',
      answer: [{ id: 'd1', score: Infinity }],
      shown: '[{"id":"d1","score":null}]',
    },
  ],
  ({ form, answer, shown }) =>
    test(`an answer that is ${form} is refused with a TypeError that shows it`, () => {
      const testCase = new QrelsCase({
        expected: new Map([['d1', 1]]),
        weight: 1,
      });

      assert.throws(
        () => new RankingComparer().compare(answer, testCase),
        (error: unknown) =>
          error instanceof TypeError &&
          error.message ===
            `An actual answer is a list of ids or of { id, score }, or its JSON text, not ${shown}`,
      );
    }),
);

test('scored ids rank by the score as a double from the highest, and equal scores rank the greater id by code points first', () => {
  // 0.5000000001 and 0.5 are one float32 but two doubles, so trec_eval 10.0
  // ranks a above b where 9.0.8 tied them. '\u{1F600}' is the greater id by
  // code points and the lesser by UTF-16 units than '￿'.
  const testCase = new QrelsCase({
    expected: new Map([
      ['a', 1],
      ['b', 2],
      ['￿', 3],
      ['\u{1F600}', 4],
      ['top', 5],
    ]),
    weight: 1,
  });

  const ranking = new RankingComparer().compare(
    [
      { id: 'a', score: 0.5000000001 },
      { id: '￿', score: 0.25 },
      { id: 'b', score: 0.5 },
      { id: '\u{1F600}', score: 0.25 },
      { id: 'top', score: 0.75 },
    ],
    testCase,
  );

  assert.deepEqual(ranking.grades, [5, 1, 2, 4, 3]);
});

test('a list of ids keeps its order as the rank, and so does its JSON text', () => {
  const testCase = new QrelsCase({
    expected: new Map([
      ['c', 3],
      ['a', 1],
      ['b', 2],
    ]),
    weight: 1,
  });
  const comparer = new RankingComparer();

  const grades = [['b', 'c', 'a'], '["b", "c", "a"]'].map(
    (answer) => comparer.compare(answer, testCase).grades,
  );

  assert.deepEqual(grades, [
    [2, 3, 1],
    [2, 3, 1],
  ]);
});

test('the grade of a document that the qrels do not hold is undefined, and a grade of 0 or below stays itself', () => {
  const testCase = new QrelsCase({
    expected: new Map([
      ['zero', 0],
      ['negative', -2],
    ]),
    weight: 1,
  });

  const ranking = new RankingComparer().compare(
    ['zero', 'unpooled', 'negative'],
    testCase,
  );

  assert.deepEqual(ranking.grades, [0, undefined, -2]);
});
