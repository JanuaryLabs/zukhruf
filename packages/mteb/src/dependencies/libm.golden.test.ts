import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { log } from './libm.ts';

// fixtures/libm/expected.json holds math.log of CPython 3.12.9 on macOS
// arm64 for the integers 1 to 16384, and the integers where that log is not
// the correctly rounded one. fixtures/libm/generate.py makes it.
type Expected = {
  readonly values: string;
  readonly misrounded: readonly {
    readonly x: number;
    readonly correctly_rounded: number;
  }[];
};

const expected: Expected = JSON.parse(
  readFileSync(
    join(import.meta.dirname, 'fixtures/libm/expected.json'),
    'utf8',
  ),
);

test("log equals the log of Python for the integers 1 to 16384, except where macOS's log is not correctly rounded", () => {
  const python = new Float64Array(
    Buffer.from(expected.values, 'base64').buffer.slice(0),
  );
  const misrounded = new Map(
    expected.misrounded.map(({ x, correctly_rounded }) => [
      x,
      correctly_rounded,
    ]),
  );

  const differences = Array.from(python, (value, index) => [
    index + 1,
    log(index + 1),
    value,
  ]).filter(([, own, value]) => own !== value);

  assert.deepEqual(
    differences.map(([x, own]) => [x, own]),
    [...misrounded],
  );
});
