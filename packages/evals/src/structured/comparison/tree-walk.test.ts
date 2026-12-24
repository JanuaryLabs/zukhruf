import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ByBestMatch,
  ComparisonSpec,
  type Item,
  JsonValue,
  TreeWalk,
  ValueVarsCase,
} from '../index.ts';

// JSON.stringify gives {} for a Map and a Set, so an actual dict of the
// package's own JsonData would be scored as an empty answer.
test('an actual Map or Set is refused with a TypeError that names what to give, and a JsonValue of the same data is compared', () => {
  const testCase = new ValueVarsCase().from({ expected: { a: 1 } });
  const data = JsonValue.from({ a: 1 }).value;
  const walk = new TreeWalk();

  const refusals = [data, new Set([1])].map((actual) => () => {
    walk.compare(actual, testCase);
  });
  const agreeing = walk
    .compare(new JsonValue(data), testCase)
    .leaves()
    .filter((pair) => pair.category === 'correct').length;

  const refused = refusals.map((refusal) => {
    try {
      refusal();
    } catch (error) {
      return (
        error instanceof TypeError &&
        /JSON text, a JsonValue or a plain JavaScript value/u.test(
          error.message,
        )
      );
    }
    return false;
  });
  assert.deepEqual(refused, [true, true]);
  assert.equal(agreeing, 1);
});

// A consumer explains an actual item with no pair (a wrong offer) by its value,
// so each array of a comparison names its items by path and value.
const shown = (items: readonly Item[]) =>
  items.map(({ path, value }) => [String(path), value]);

test('a set array by best match names the actual item that has no pair, with its path and its value, and pairs the others', () => {
  const credits = { kind: 'credits', amount: 5000 };
  const discount = { kind: 'discount', percent: 50 };
  const lookalike = {
    kind: 'credits',
    amount: 100_000,
    quote: 'Startups in our program raised $100,000',
  };
  const walk = new TreeWalk(
    new ComparisonSpec({ arrays: { '$.offers': new ByBestMatch() } }),
  );

  const [offers] = walk
    .compare(
      { offers: [lookalike, credits, discount] },
      new ValueVarsCase().from({ expected: { offers: [credits, discount] } }),
    )
    .arrays();

  assert.deepEqual(shown(offers?.unpairedActual ?? []), [
    ['$.offers[0]', JsonValue.from(lookalike).value],
  ]);
  assert.deepEqual(shown(offers?.unpairedExpected ?? []), []);
  assert.deepEqual(
    offers?.pairs.map(({ actual, expected }) => [
      shown([actual]),
      shown([expected]),
    ]),
    [
      [
        [['$.offers[1]', JsonValue.from(credits).value]],
        [['$.offers[0]', JsonValue.from(credits).value]],
      ],
      [
        [['$.offers[2]', JsonValue.from(discount).value]],
        [['$.offers[1]', JsonValue.from(discount).value]],
      ],
    ],
  );
  assert.deepEqual([offers.expected, offers.actual, offers.paired], [2, 3, 2]);
});

test('an array by position leaves the actual item after the last expected item without a pair', () => {
  const [tags] = new TreeWalk()
    .compare(
      { tags: ['a', 'b', 'c'] },
      new ValueVarsCase().from({ expected: { tags: ['a', 'x'] } }),
    )
    .arrays();

  assert.deepEqual(shown(tags?.unpairedActual ?? []), [['$.tags[2]', 'c']]);
  assert.deepEqual(shown(tags?.unpairedExpected ?? []), []);
  assert.equal(tags?.paired, 2);
});

test('an array by position leaves each expected item after the last actual item without a pair', () => {
  const [tags] = new TreeWalk()
    .compare(
      { tags: ['a'] },
      new ValueVarsCase().from({ expected: { tags: ['a', 'b', 'c'] } }),
    )
    .arrays();

  assert.deepEqual(shown(tags?.unpairedExpected ?? []), [
    ['$.tags[1]', 'b'],
    ['$.tags[2]', 'c'],
  ]);
  assert.deepEqual(shown(tags?.unpairedActual ?? []), []);
  assert.deepEqual([tags?.expected, tags?.actual, tags?.paired], [3, 1, 1]);
});

test('an actual item that has a pair and a field its expected item lacks is not unpaired', () => {
  const [offers] = new TreeWalk()
    .compare(
      { offers: [{ kind: 'credits', note: 'extra' }] },
      new ValueVarsCase().from({ expected: { offers: [{ kind: 'credits' }] } }),
    )
    .arrays();

  assert.deepEqual(shown(offers?.unpairedActual ?? []), []);
  assert.equal(offers?.paired, 1);
});

test('when one side has no array at the path, each item of the other side has no pair', () => {
  const walk = new TreeWalk();

  const [actualOnly] = walk
    .compare(
      { offers: ['a', 'b'] },
      new ValueVarsCase().from({ expected: { offers: null } }),
    )
    .arrays();
  const [expectedOnly] = walk
    .compare({}, new ValueVarsCase().from({ expected: { offers: ['c'] } }))
    .arrays();

  assert.deepEqual(
    [
      shown(actualOnly?.unpairedActual ?? []),
      shown(actualOnly?.unpairedExpected ?? []),
    ],
    [
      [
        ['$.offers[0]', 'a'],
        ['$.offers[1]', 'b'],
      ],
      [],
    ],
  );
  assert.deepEqual(
    [
      shown(expectedOnly?.unpairedActual ?? []),
      shown(expectedOnly?.unpairedExpected ?? []),
    ],
    [[], [['$.offers[0]', 'c']]],
  );
});

test('an array inside a paired item names its unpaired actual item at the actual position of that item', () => {
  const walk = new TreeWalk(
    new ComparisonSpec({ arrays: { '$.offers': new ByBestMatch() } }),
  );

  const tags = walk
    .compare(
      {
        offers: [
          { kind: 'discount', tags: ['b'] },
          { kind: 'credits', tags: ['a', 'extra'] },
        ],
      },
      new ValueVarsCase().from({
        expected: {
          offers: [
            { kind: 'credits', tags: ['a'] },
            { kind: 'discount', tags: ['b'] },
          ],
        },
      }),
    )
    .arrays()
    .filter((items) => String(items.field) === '$.offers[*].tags');

  assert.deepEqual(
    tags.map((items) => shown(items.unpairedActual)),
    [[['$.offers[1].tags[1]', 'extra']], []],
  );
  assert.deepEqual(
    tags.map((items) =>
      items.pairs.map(({ actual, expected }) => [
        String(actual.path),
        String(expected.path),
      ]),
    ),
    [
      [['$.offers[1].tags[0]', '$.offers[0].tags[0]']],
      [['$.offers[0].tags[0]', '$.offers[1].tags[0]']],
    ],
  );
});
