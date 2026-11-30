# json.dumps moves here at its fifth place, and its options are the keyword arguments of the caller

Status: Accepted 2026-11-30 (backlog #4426).

Decision-makers: Ezz chose the names of the options ("Go, camelCase"). The zukhruf session of #4426 decided the rest from CPython 3.12's Lib/json/encoder.py and Modules/\_json.c.

Five places in the workspace write CPython's `json.dumps` by hand:

| Place                                                                  | Python that it ports                                                        |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `@zukhruf/mteb` `results/json.ts` `pythonJsonDumps`                    | MTEB's result files: `indent`, `ensure_ascii`, the NaN tokens, `default`    |
| `@zukhruf/evals` `structured/cpython/python-text.ts` `canonicalJson`   | `sort_keys=True, separators=(',', ':'), ensure_ascii=False`                 |
| `@zukhruf/vector-decisions` `decision-model/json-text.ts` `pythonJson` | Venn's decision text: `ensure_ascii=False, sort_keys=True, allow_nan=False` |
| `@zukhruf/vector-decisions` `service/indexes.ts` `#pythonList`         | Venn's index list: `json.dumps([ids, outcomes])`                            |
| `@zukhruf/vector-decisions` `calibration/calibrations.ts`              | Venn's calibrations: `json.dumps(calibrations, indent=2)`                   |

The copies differ from CPython. `pythonJson` writes a lone surrogate as an escape, where Python writes it raw, and it sorts such a key after U+E000. `calibrations.ts` writes `2` and `1e-7`, where Python writes `2.0` and `1e-07`. mteb's own sort of keys puts the integer-like keys first again. ADR 0001 kept `json.dumps` with each consumer, because each place had another configuration. The configuration is the keyword arguments of one function, so the knowledge is the same in each place. This is the fifth place, so the rule moves here (workspace ADR 0001, rule 2).

## Decision

```ts
function dumpsJson(value: JsonData, options?: DumpsOptions): string;

interface DumpsOptions {
  readonly indent?: number | string; // indent
  readonly separators?: readonly [item: string, key: string]; // separators
  readonly sortKeys?: boolean; // sort_keys
  readonly ensureAscii?: boolean; // ensure_ascii
  readonly allowNan?: boolean; // allow_nan
}
```

- **The options are the keyword arguments of `json.dumps`, with the names of this package.** A caller writes the same arguments as the Python program that it ports. A missing option has CPython's default. When `indent` is given and `separators` is not, the item separator is `','` (encoder.py:154-157).
- **The value is `JsonData`.** An int is a `bigint` and a float a `number`, so `1` and `1.0` stay apart, and a dict is a `Map` in the order of its keys. Each `JsonData` value has a text, so there is no `default` and no `skipkeys`.
- **How a JavaScript value becomes `JsonData` stays with each caller.** mteb reads a safe integer as an int and drops an `undefined` member; Venn's text reads the value back with `loadsJson(JSON.stringify(value))`. These are rules of each program, not of CPython (ADR 0001).
- **The errors are those of CPython, with the classes of this package.** A NaN or an infinity with `allowNan: false`, and an int of more than 4300 digits, throw a `RangeError`, as Python raises a `ValueError` (as `loadsJson`). An `indent` that is not an integer throws a `TypeError`, as `' ' * 2.5` does. A list or a dict that holds itself throws a `TypeError` with Python's message `Circular reference detected`, as `JSON.stringify` throws a `TypeError` for the same input; Python raises a `ValueError` here. A list that two places hold is written in each place.

## Considered Options

- **Keep the copies.** Each copy already differs from CPython in a rule, and each fix then needs five edits.
- **Options over plain JavaScript values, with a `default` hook.** A `number` cannot tell `1` from `1.0`, so each caller still needs its own rule for an int. `JsonData` already answers that question (ADR 0002).
- **`dumpsJson` over `JsonData`, with the keyword arguments as options.** This option was selected.

## Consequences

- mteb, evals and vector-decisions delete their copies and call `dumpsJson` in the same commit. vector-decisions gains a dependency on this package.
- The lone surrogate and the calibrations differ no more from Venn.
- A repository outside this workspace with a copy, such as offers-evals, moves after the release that has `dumpsJson`.

## Confirmation

- The golden test `src/cpython.golden.test.ts` runs each case of `json.dumps` that `src/fixtures/cpython/generate.py` wrote with CPython 3.12.9: each option alone, the five calls of the consumers, and each error with its message. The text crosses as code points, so a lone surrogate stays as it is.
- `src/dumps-json.test.ts` holds the values that a tree cannot hold: three values that hold themselves, and a list in two places. Without the removal of the marker on the way out, the list in two places throws.
- Each test failed before the code that makes it pass, except the list in two places, which passes without the markers too and fails under the mutation that keeps each marker.
