import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Penalized, Ratio, ScorerSet } from '../../index.ts';
import {
  JsonSchema,
  JsonValue,
  RequiredKeyRecall,
  TreeWalk,
  ValidSchema,
  ValueVarsCase,
} from '../index.ts';

// An answer is a list of offers, and each offer must have a kind and a value.
const offers = new JsonSchema(
  JsonValue.from({
    type: 'object',
    properties: {
      offers: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            kind: { type: 'string' },
            value: { type: 'number' },
            tiers: {
              type: 'array',
              items: {
                type: 'object',
                properties: { name: { type: 'string' } },
                required: ['name'],
              },
            },
          },
          required: ['kind', 'value'],
        },
      },
    },
    required: ['offers'],
  }),
  { draft: '7' },
);

const ratios = (actual: unknown, schema: JsonSchema = offers) =>
  Object.fromEntries(
    new ScorerSet(
      {
        'as evaluate.py': new RequiredKeyRecall(),
        'actual items only': new RequiredKeyRecall({ actualItemsOnly: true }),
      },
      { comparer: new TreeWalk() },
    ).score(actual, new ValueVarsCase({ schema }).from({ expected: {} }))
      .ratios,
  );

test('with actualItemsOnly, an answer with an empty array has every required key, as the keys of an item are required only of an item; without it the keys of the items count, as evaluate.py counts them', () => {
  assert.deepEqual(ratios({ offers: [] }), {
    'as evaluate.py': new Ratio(1, 3),
    'actual items only': new Ratio(1, 1),
  });
});

test('with actualItemsOnly, an answer without the array lacks the array alone', () => {
  assert.deepEqual(ratios({}), {
    'as evaluate.py': new Ratio(0, 3),
    'actual items only': new Ratio(0, 1),
  });
});

test('with actualItemsOnly, an item that lacks a required key still lacks it', () => {
  assert.deepEqual(ratios({ offers: [{ kind: 'credits' }] }), {
    'as evaluate.py': new Ratio(2, 3),
    'actual items only': new Ratio(2, 3),
  });
});

test('with actualItemsOnly, the keys of the items of an inner array are required only where an item of the outer array has an item of the inner one', () => {
  const tiersRequired = new JsonSchema(
    JsonValue.from({
      type: 'object',
      properties: {
        offers: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              tiers: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: { name: { type: 'string' } },
                  required: ['name'],
                },
              },
            },
            required: ['tiers'],
          },
        },
      },
      required: ['offers'],
    }),
    { draft: '7' },
  );

  assert.deepEqual(ratios({ offers: [{ tiers: [] }] }, tiersRequired), {
    'as evaluate.py': new Ratio(2, 3),
    'actual items only': new Ratio(2, 2),
  });
  assert.deepEqual(ratios({ offers: [{ tiers: [{}] }] }, tiersRequired), {
    'as evaluate.py': new Ratio(2, 3),
    'actual items only': new Ratio(2, 3),
  });
});

test('a required that is a str requires each of its code points as a key, as the for loop of evaluate.py reads a str', () => {
  // Arrange
  const schema = new JsonSchema(
    JsonValue.from({ type: 'object', required: '😀' }),
    { draft: '7' },
  );

  // Act
  const { ratios } = new ScorerSet(
    { recall: new RequiredKeyRecall() },
    { comparer: new TreeWalk() },
  ).score({ '😀': 1 }, new ValueVarsCase({ schema }).from({ expected: {} }));

  // Assert
  assert.deepEqual(ratios.get('recall'), new Ratio(1, 1));
});

test('a required entry that is not a string names no key, so every value lacks it, also a value that has its text as a key; a gate on the schema makes the score 0, as evaluate.py scores an invalid schema', () => {
  const schema = new JsonSchema(
    JsonValue.from({
      type: 'object',
      properties: { a: { type: 'object', required: [1] } },
      required: ['a', 1, null, { b: 1 }],
    }),
    { draft: '7' },
  );
  const actual = { a: { 1: true }, 1: true, null: true, '[object Object]': 1 };

  assert.deepEqual(ratios(actual, schema), {
    'as evaluate.py': new Ratio(1, 5),
    'actual items only': new Ratio(1, 5),
  });
  assert.deepEqual(
    new Penalized(new RequiredKeyRecall(), new ValidSchema()).score(
      new TreeWalk().compare(
        actual,
        new ValueVarsCase({ schema }).from({ expected: {} }),
      ),
    ),
    new Ratio(0, 5),
  );
});
