import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { type JsonData, dumpsJson } from './index.ts';

// generate.py writes a value as a tree, so a value that holds itself, or one
// list in two places, cannot cross to the golden test. CPython 3.12 raises
// ValueError('Circular reference detected') for each of these values:
//   a = []; a.append(a); json.dumps(a)
//   d = {}; d["x"] = d; json.dumps(d)
//   d = {}; d["a"] = [d]; json.dumps(d, indent=2)
const cycles = (): { name: string; value: JsonData; indent?: number }[] => {
  const list: JsonData[] = [];
  list.push(list);
  const dict = new Map<string, JsonData>();
  dict.set('x', dict);
  const deep = new Map<string, JsonData>();
  deep.set('a', [deep]);
  return [
    { name: 'a list that holds itself', value: list },
    { name: 'a dict that holds itself', value: dict },
    {
      name: 'a dict that holds itself in a list, under indent',
      value: deep,
      indent: 2,
    },
  ];
};

void test.each(cycles(), ({ name, value, indent }) =>
  test(`dumpsJson throws a TypeError for ${name}, where json.dumps raises 'Circular reference detected'`, () => {
    assert.throws(
      () => dumpsJson(value, indent === undefined ? {} : { indent }),
      {
        name: 'TypeError',
        message: 'Circular reference detected',
      },
    );
  }),
);

// CPython 3.12: s = [1]; json.dumps([s, s, {"a": s}]) and the same with
// indent=2. A list in two places is not a cycle: each place writes it.
void test.each(
  [
    { indent: undefined, text: '[[1], [1], {"a": [1]}]' },
    {
      indent: 2,
      text: '[\n  [\n    1\n  ],\n  [\n    1\n  ],\n  {\n    "a": [\n      1\n    ]\n  }\n]',
    },
  ],
  ({ indent, text }) =>
    test(`dumpsJson writes a list that two places hold in each place, as json.dumps does (indent ${indent ?? 'none'})`, () => {
      const shared: JsonData[] = [1n];

      const written = dumpsJson(
        [shared, shared, new Map([['a', shared]])],
        indent === undefined ? {} : { indent },
      );

      assert.equal(written, text);
    }),
);
