import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';
import { dumpsJson } from '@zukhruf/python';

import { pydanticJsonDumps, pythonJsonLoads, toJsonData } from './json.ts';

// Python 3.12 printed these with json.dumps(value, indent=2) and repr().
test('toJsonData gives dumpsJson the value that json.dump(value, indent=2) writes, with empty containers on one line and NaN as a token', () => {
  const value = { a: [], b: {}, c: [1, 2], d: NaN, e: 'é\u007f' };

  const text = dumpsJson(toJsonData(value), { indent: 2 });

  assert.equal(
    text,
    '{\n  "a": [],\n  "b": {},\n  "c": [\n    1,\n    2\n  ],\n  "d": NaN,\n  "e": "\\u00e9\\u007f"\n}',
  );
});

test('toJsonData gives dumpsJson the value that json.dumps(value) writes, with ", " and ": " as separators', () => {
  const value = { task: 't', splits: ['test'], version: { mteb: null } };

  const text = dumpsJson(toJsonData(value));

  assert.equal(
    text,
    '{"task": "t", "splits": ["test"], "version": {"mteb": null}}',
  );
});

test('toJsonData gives dumpsJson the infinities and an astral character, which json.dumps(value) writes as tokens and as two surrogates', () => {
  const value = [Infinity, -Infinity, '😀', 'a"b\\c\n'];

  const text = dumpsJson(toJsonData(value));

  assert.equal(
    text,
    '[Infinity, -Infinity, "\\ud83d\\ude00", "a\\"b\\\\c\\n"]',
  );
});

// The texts of CPython 3.12.9 for the values that MTEB holds, from
// uv run --no-project --python 3.12 python -I -c 'import json, datetime;
//   d = datetime.datetime(2026, 10, 28, tzinfo=datetime.timezone.utc);
//   print(json.dumps(-0.0), json.dumps(9007199254740992.0),
//     json.dumps({"a": 1}), json.dumps({1: "x"}),
//     json.dumps(d, default=lambda o: "a fallback text")); json.dumps(d)'
// which prints -0.0 9007199254740992.0 {"a": 1} {"1": "x"} "a fallback text",
// then raises "TypeError: Object of type datetime is not JSON serializable".
const date = new Date('2026-10-28T08:12:02.003Z');
void test.each(
  [
    { rule: '-0 is a float', value: -0, text: '-0.0' },
    {
      rule: '2 ** 53 is a float, past the safe integers',
      value: 2 ** 53,
      text: '9007199254740992.0',
    },
    {
      rule: 'an object leaves out a member that is undefined',
      value: { a: 1, b: undefined },
      text: '{"a": 1}',
    },
    {
      rule: 'a Map with a number key is a dict with a str key',
      value: new Map([[1, 'x']]),
      text: '{"1": "x"}',
    },
    {
      rule: 'a Date with a fallback is the text that the fallback gives',
      value: date,
      fallback: () => 'a fallback text',
      text: '"a fallback text"',
    },
    {
      rule: 'a Date without a fallback is a TypeError',
      value: date,
      error: 'Object of type datetime is not JSON serializable',
    },
  ],
  ({ rule, value, fallback, text, error }) =>
    test(`toJsonData: ${rule}, as json.dumps writes it`, () => {
      const dumps = () => dumpsJson(toJsonData(value, fallback));

      if (error === undefined) assert.equal(dumps(), text);
      else assert.throws(dumps, { name: 'TypeError', message: error });
    }),
);

test('pythonJsonLoads reads the NaN and Infinity tokens and leaves the same words inside strings', () => {
  const text = '{"a": NaN, "b": [-Infinity, Infinity], "c": "NaN: Infinity"}';

  const value = pythonJsonLoads(text);

  assert.deepEqual(value, {
    a: NaN,
    b: [-Infinity, Infinity],
    c: 'NaN: Infinity',
  });
});

// CPython 3.12 json.loads raises "Expecting property name enclosed in double
// quotes" for each of these: the tokens are values only.
void test.each(
  ['{NaN: 1}', '{Infinity: 1}', '{-Infinity: 1}', '{"a": {NaN: 1}}'],
  (text) =>
    test(`pythonJsonLoads refuses ${text}, a token in the place of a key`, () => {
      assert.throws(() => pythonJsonLoads(text), { name: 'SyntaxError' });
    }),
);

test('pydanticJsonDumps writes NaN as null, a date as an ISO string and keeps characters outside ASCII', () => {
  const value = {
    score: NaN,
    date: new Date('2026-10-28T08:12:02.003Z'),
    name: 'é',
  };

  const text = pydanticJsonDumps(value);

  assert.equal(
    text,
    '{\n  "score": null,\n  "date": "2026-10-28T08:12:02.003Z",\n  "name": "é"\n}',
  );
});
