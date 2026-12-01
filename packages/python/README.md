# @zukhruf/python

The results of CPython 3.12 in JavaScript, to the last bit: the `sum()` of floats, the `repr()` of a float, the order of two strings, `json.loads`, `json.dumps`, the white space of `str.isspace()`, and the word characters of `\w`. Use it when a TypeScript port must give the same numbers and text as a Python program, such as a benchmark's scorer.

The package is public on npm. Until 2026-11-07 it was private and reached through a workspace path (ADR 0001); it became public with `@zukhruf/evals`, which depends on it (backlog #3888).

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```sh
npm install @zukhruf/python
```

```ts
import {
  type JsonData,
  NeumaierSum,
  PYTHON_SPACE,
  PYTHON_WORD,
  compareStrings,
  dumpsJson,
  floatRepr,
  loadsJson,
  toJsonParseValue,
} from '@zukhruf/python';

NeumaierSum.of([0.1, 0.2, 0.3]); // 0.6, as sum([0.1, 0.2, 0.3]) in Python
NeumaierSum.mean([0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1]); // 0.1, as sum(values) / len(values) in Python
floatRepr(1e16); // '1e+16', as repr(1e16)
['é', '😀', '￿'].toSorted(compareStrings); // ['é', '￿', '😀'], as sorted() in Python
const value: JsonData = loadsJson('{"b": 1, "10": 2.0, "a": NaN}');
// Map { 'b' => 1n, '10' => 2, 'a' => NaN }
toJsonParseValue(value); // { '10': 2, b: 1, a: NaN }, for a validator
dumpsJson(value, { sortKeys: true }); // '{"10": 2.0, "a": NaN, "b": 1}', as json.dumps(value, sort_keys=True)
new RegExp(`[${PYTHON_SPACE}]+`, 'u'); // Python's \s
new RegExp(`[${PYTHON_WORD}]+`, 'u'); // Python's \w
```

| Export             | CPython                                  | What it keeps                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------ | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NeumaierSum`      | `sum()` of floats (Python/bltinmodule.c) | Neumaier's compensated sum. It starts at 0 and adds the compensation only when that is not 0 and is finite, so `[1e308, 1e308, -1e308]` gives `Infinity` and `[-0.0]` gives `0`. `add` and `value` give a running sum; `NeumaierSum.of(values)` sums an iterable. `NeumaierSum.mean(values)` is `sum(values) / len(values)`, and no value throws a `RangeError` (Python's `ZeroDivisionError`, ADR 0003).                                                                                                                                                                                          |
| `compareStrings`   | the order of two `str`                   | The order of the Unicode code points, as `sorted()` gives. JavaScript's `<` compares UTF-16 code units, so a character above U+FFFF sorts before U+E000 to U+FFFF there and after them in Python.                                                                                                                                                                                                                                                                                                                                                                                                  |
| `dumpsJson`        | `json.dumps`                             | The text of `json.dumps`. Each keyword argument is an option: `indent` is `indent`, `separators` is `separators`, `sort_keys` is `sortKeys`, `ensure_ascii` is `ensureAscii` and `allow_nan` is `allowNan`, with CPython's defaults. A dict keeps the order of its `Map`, or `sortKeys` sorts its keys by code point. A float is its `repr()`, and an int its digits. A NaN or an infinity with `allowNan: false`, or an int of more than 4300 digits, throws a `RangeError` (Python's `ValueError`). A fractional `indent`, or a list or dict that holds itself, throws a `TypeError` (ADR 0004). |
| `floatRound`       | `round()` of a float with no digits      | The nearest integer, a tie to the even one: `floatRound(2.5)` is `2`, `floatRound(1.5)` is `2`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `floatRepr`        | `repr()` of a float                      | The shortest digits, fixed notation for exponents from -4 to 15, and always a fraction: `1.0`, `1e+16`, `1e-05`, `-0.0`, `nan`, `inf`.                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `loadsJson`        | `json.loads`                             | A dict is a `Map` in the order of its keys, and a repeated key keeps its first place and its last value. An int is a `bigint` and a float a `number`, so `1` and `1.0` stay apart. `NaN`, `Infinity` and `-Infinity` are numbers. Text that is not JSON throws a `SyntaxError` (Python's `JSONDecodeError`). An int of more than 4300 digits throws a `RangeError` (Python's `ValueError`).                                                                                                                                                                                                        |
| `JsonData`         | the values of `json.loads`               | `null`, `boolean`, `bigint`, `number`, `string`, arrays and `Map`s of them. They are mutable, as in Python, so `Array.isArray` and `instanceof Map` narrow a value.                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `PYTHON_SPACE`     | `str.isspace()`, `\s`, `str.split()`     | The body of a RegExp class. It has U+001C to U+001F, which JavaScript's `\s` lacks, and lacks U+FEFF, which JavaScript's `\s` has.                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `PYTHON_WORD`      | `\w` of a `str` pattern                  | The body of a RegExp class: letters, numbers and `_`. It equals CPython 3.12's `\w` for each character of Unicode 15.0. Node knows characters of later Unicode versions, which it reads as `\w` and Python 3.12 does not.                                                                                                                                                                                                                                                                                                                                                                          |
| `toJsonParseValue` | none: the way out of `JsonData`          | The value that `JSON.parse` gives for the same text, for code that reads only plain JavaScript, such as a JSON Schema validator. A dict becomes an object, so its integer-like keys move first. An int becomes the nearest `number`, so an int beyond 2^53 loses digits. The int `-0` gives `0`. Keep the `JsonData`, and convert only where such code reads it (ADR 0002).                                                                                                                                                                                                                        |
| `JsonParseValue`   | none                                     | The type of a value of `toJsonParseValue`: `null`, `boolean`, `number`, `string`, arrays and plain objects of them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

## Errors

| Error         | When                                                                                                                                                                                                                                                                                                                       |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TypeError`   | `dumpsJson` gets an `indent` that is not an integer, as `' ' * 2.5` raises a `TypeError`, or a list or a dict that holds itself (Python raises a `ValueError`; `JSON.stringify` throws a `TypeError`).                                                                                                                     |
| `SyntaxError` | `loadsJson` reads a text that is not JSON, as Python raises a `JSONDecodeError`. Comments and trailing commas are not JSON, and a `NaN`, `Infinity` or `-Infinity` key is not either.                                                                                                                                      |
| `RangeError`  | `loadsJson` reads or `dumpsJson` writes an int of more than 4300 digits, as Python raises a `ValueError` (`sys.int_info.default_max_str_digits`). `dumpsJson` gets a NaN or an infinity with `allowNan: false`, as Python raises a `ValueError`. `NeumaierSum.mean` gets no value, as Python raises a `ZeroDivisionError`. |

The golden test `src/cpython.golden.test.ts` proves each error against CPython 3.12.

## API

```ts
function compareStrings(left: string, right: string): number;

interface DumpsOptions {
  readonly indent?: number | string;
  readonly separators?: readonly [item: string, key: string];
  readonly sortKeys?: boolean;
  readonly ensureAscii?: boolean;
  readonly allowNan?: boolean;
}

function dumpsJson(value: JsonData, options?: DumpsOptions): string; // throws RangeError, TypeError

function floatRepr(value: number): string;

function floatRound(value: number): number;

type JsonData =
  | null
  | boolean
  | bigint
  | number
  | string
  | JsonData[]
  | Map<string, JsonData>;

function loadsJson(text: string): JsonData; // throws SyntaxError, RangeError

class NeumaierSum {
  static of(values: Iterable<number>): number;
  static mean(values: Iterable<number>): number; // throws RangeError for no value
  add(value: number): void;
  get value(): number;
}

const PYTHON_SPACE: string; // the body of a RegExp class, u flag
const PYTHON_WORD: string; // the body of a RegExp class, u flag

type JsonParseValue =
  | null
  | boolean
  | number
  | string
  | JsonParseValue[]
  | { [key: string]: JsonParseValue };

function toJsonParseValue(value: JsonData): JsonParseValue;
```

## Documentation

**Recipes**

- [Give a JsonData value to a schema validator at an edge](./docs/recipes/give-json-data-to-a-validator-at-an-edge.md)

**Decisions**

- [ADR 0001: one home for the CPython rules that three places copied, reached through a workspace path](docs/adr/0001-one-home-for-the-cpython-rules-that-three-places-copied.md)
- [ADR 0002: JsonData has one way out, and code takes it only at an edge](docs/adr/0002-json-data-has-one-way-out-at-an-edge.md)
- [ADR 0003: the mean that a Python program writes as sum(values) / len(values) is NeumaierSum.mean](docs/adr/0003-the-mean-of-a-python-program-is-neumaier-sum-mean.md)
- [ADR 0004: json.dumps moves here at its fifth place, and its options are the keyword arguments of the caller](docs/adr/0004-json-dumps-moves-here-at-its-fifth-place.md)
