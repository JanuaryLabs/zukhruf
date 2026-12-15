# Recipe: Generate combinatorial tests for test.each

**Use case.** A function takes several options, and a bug often shows only for one combination of them: a compression level that fails only on empty input, or a quality that fails only on data that does not compress. NIST's research on combinatorial testing found that most failures need two or more options together to appear (Kuhn, Kacker & Lei, _Introduction to Combinatorial Testing_, CRC Press 2013; [NIST ACTS](https://csrc.nist.gov/projects/automated-combinatorial-testing-for-software)). A table of rows written by hand misses combinations, and it gets old when an option gets a new value. Declare the options as a search space, and let the search space generate the rows.

**What you need.** `SearchSpace` and `grid` from `@zukhruf/search-space`, `test` from `@zukhruf/parameterized-test`, and an invariant: a rule that holds for each configuration.

## The steps

1. Declare each option as a factor, and each value to test as a level with its source. Put an option that applies to one level only on that level, as a conditional factor.
2. Give the grid to `test.each`: `test.each([...grid(space)], (configuration) => test(…))`.
3. Name each test with the configuration's values and the start of its `id`.
4. In each test, check the invariant, not an expected value for the row.

## The program

The program tests round trips through `node:zlib`: for each configuration, `decompress(compress(input))` equals the input. gzip and deflate each own a factor `level`, and brotli owns a factor `quality`. Two levels of one factor may each own a factor of the same name, because they never appear in one configuration ([ADR 0002](../adr/0002-a-conditional-factor-lives-on-the-level-that-enables-it.md)). The levels come from the [zlib constants](https://nodejs.org/api/zlib.html#zlib-constants) and the [Brotli constants](https://nodejs.org/api/zlib.html#brotli-constants) of Node.js, and the [zlib manual](https://zlib.net/manual.html). The random bytes come from a seeded generator, so each run tests the same bytes.

```ts title="round-trip.test.ts"
import type { TestContext } from 'node:test';
import {
  brotliCompressSync,
  brotliDecompressSync,
  constants,
  deflateSync,
  gunzipSync,
  gzipSync,
  inflateSync,
} from 'node:zlib';

import { test } from '@zukhruf/parameterized-test';
import { defaultRng } from '@zukhruf/random';
import { SearchSpace, grid } from '@zukhruf/search-space';

const zlibLevels = [
  {
    value: 1,
    source:
      'zlib.constants.Z_BEST_SPEED (https://nodejs.org/api/zlib.html#zlib-constants)',
  },
  {
    value: 6,
    source:
      'Z_DEFAULT_COMPRESSION, "currently equivalent to level 6" (https://zlib.net/manual.html)',
  },
  {
    value: 9,
    source:
      'zlib.constants.Z_BEST_COMPRESSION (https://nodejs.org/api/zlib.html#zlib-constants)',
  },
] as const;

const space = new SearchSpace({
  algorithm: [
    {
      value: 'gzip',
      source: 'RFC 1952, gzipSync and gunzipSync',
      factors: { level: zlibLevels },
    },
    {
      value: 'deflate',
      source: 'RFC 1950 around RFC 1951, deflateSync and inflateSync',
      factors: { level: zlibLevels },
    },
    {
      value: 'brotli',
      source: 'RFC 7932, brotliCompressSync and brotliDecompressSync',
      factors: {
        quality: [
          {
            value: 0,
            source:
              'zlib.constants.BROTLI_MIN_QUALITY (https://nodejs.org/api/zlib.html#brotli-constants)',
          },
          { value: 4, source: 'a quality between the two ends' },
          {
            value: 11,
            source:
              'zlib.constants.BROTLI_MAX_QUALITY, also the default (https://nodejs.org/api/zlib.html#brotli-constants)',
          },
        ],
      },
    },
  ],
  input: [
    {
      value: 'empty',
      source: 'a stream with no data still has a header and a trailer',
    },
    { value: 'one byte', source: 'the smallest input with data' },
    {
      value: '64 KiB of repeated text',
      source:
        'four chunks of Z_DEFAULT_CHUNK (16 KiB), with matches at distances up to 32 KiB (RFC 1951 section 2)',
    },
    {
      value: '64 KiB of random bytes',
      source:
        'data that does not compress: stored blocks (RFC 1951 section 3.2.4), uncompressed meta-blocks (RFC 7932 section 9.2)',
    },
  ],
});

const inputs = {
  empty: Buffer.alloc(0),
  'one byte': Buffer.from('a'),
  '64 KiB of repeated text': Buffer.from(
    'The quick brown fox jumps over the lazy dog. '.repeat(1457),
  ).subarray(0, 65_536),
  '64 KiB of random bytes': Buffer.from(
    defaultRng(31957).integers(0, 256, 65_536),
  ),
};

void test.each([...grid(space)], (configuration) => {
  const { values } = configuration;
  const setting =
    values.algorithm === 'brotli'
      ? `quality ${values.quality}`
      : `level ${values.level}`;
  return test(`${values.algorithm} ${setting}, ${values.input} (${configuration.id.slice(0, 8)})`, (t: TestContext) => {
    const input = inputs[values.input];
    let output: Buffer;
    switch (values.algorithm) {
      case 'gzip':
        output = gunzipSync(gzipSync(input, { level: values.level }));
        break;
      case 'deflate':
        output = inflateSync(deflateSync(input, { level: values.level }));
        break;
      case 'brotli':
        output = brotliDecompressSync(
          brotliCompressSync(input, {
            params: { [constants.BROTLI_PARAM_QUALITY]: values.quality },
          }),
        );
        break;
    }
    t.assert.deepStrictEqual(output, input);
  });
});
```

Run it from a folder with the workspace's `node_modules` linked into it:

```sh
node --conditions=@zukhruf/source --test --test-reporter=spec round-trip.test.ts
```

Output (the durations change from run to run):

```
✔ gzip level 1, empty (42373274) (1.472429ms)
✔ gzip level 1, one byte (3ee0b3f2) (0.129541ms)
✔ gzip level 1, 64 KiB of repeated text (4813ce1b) (0.163091ms)
✔ gzip level 1, 64 KiB of random bytes (56589eb0) (0.860576ms)
✔ gzip level 6, empty (8e591111) (0.093251ms)
✔ gzip level 6, one byte (483fd330) (0.06927ms)
✔ gzip level 6, 64 KiB of repeated text (57f9c747) (0.203682ms)
✔ gzip level 6, 64 KiB of random bytes (878e41a8) (0.870325ms)
✔ gzip level 9, empty (143a962b) (0.076751ms)
✔ gzip level 9, one byte (bb476c53) (0.111331ms)
✔ gzip level 9, 64 KiB of repeated text (13f43fb4) (0.207911ms)
✔ gzip level 9, 64 KiB of random bytes (5a08586a) (0.866926ms)
✔ deflate level 1, empty (2e5fe9b0) (0.104861ms)
✔ deflate level 1, one byte (4f3a952f) (0.03679ms)
✔ deflate level 1, 64 KiB of repeated text (698df998) (0.106671ms)
✔ deflate level 1, 64 KiB of random bytes (2ae29802) (0.843995ms)
✔ deflate level 6, empty (b6d43b69) (0.04216ms)
✔ deflate level 6, one byte (508d615e) (0.02245ms)
✔ deflate level 6, 64 KiB of repeated text (6b7704a6) (0.174351ms)
✔ deflate level 6, 64 KiB of random bytes (e61bfdbf) (0.912836ms)
✔ deflate level 9, empty (6f1de919) (0.04284ms)
✔ deflate level 9, one byte (3270db9c) (0.03003ms)
✔ deflate level 9, 64 KiB of repeated text (feda289d) (0.200281ms)
✔ deflate level 9, 64 KiB of random bytes (d0b1c10b) (0.878735ms)
✔ brotli quality 0, empty (95b581a1) (0.231792ms)
✔ brotli quality 0, one byte (5669d0c1) (0.04728ms)
✔ brotli quality 0, 64 KiB of repeated text (462013ce) (0.126981ms)
✔ brotli quality 0, 64 KiB of random bytes (e657c444) (0.092751ms)
✔ brotli quality 4, empty (1f39dd5a) (0.01888ms)
✔ brotli quality 4, one byte (9fd06740) (0.03025ms)
✔ brotli quality 4, 64 KiB of repeated text (c32395e9) (0.269662ms)
✔ brotli quality 4, 64 KiB of random bytes (bcc6c209) (0.271302ms)
✔ brotli quality 11, empty (048f4bc9) (0.232801ms)
✔ brotli quality 11, one byte (d3eb824d) (0.149651ms)
✔ brotli quality 11, 64 KiB of repeated text (50f49405) (1.796862ms)
✔ brotli quality 11, 64 KiB of random bytes (a9ae13ab) (8.132392ms)
ℹ tests 36
ℹ suites 0
ℹ pass 36
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 117.529632
```

## Why it works

The search space and `test.each` each do one job. The search space generates the rows: every legal configuration, in a fixed order ([ADR 0004](../adr/0004-the-grid-is-ordered-by-declaration-and-decoded-by-index.md)). `test.each` registers each row as a test of its own, with its own name and result, so one failed configuration does not hide the others.

Each test checks an invariant, so no row needs an expected value. A round trip gives back its input for each algorithm, setting and input. Thus a new level, such as a fourth input, adds its rows to the grid with no other change. The size of this space is (3 + 3 + 3) × 4 = 36 (`space.size.count` is `36n`), and the run reports 36 tests.

The type of `configuration.values` follows from the declaration. In the `switch`, `values.level` exists only for gzip and deflate, and `values.quality` only for brotli.

The parameter `t` has the type `TestContext`. `t.assert.deepStrictEqual` is an assertion function, and TypeScript calls an assertion function only through names with a declared type (error TS2775).

## Things to know

- **A failed row names its configuration.** The name gives the values and the first 8 characters of the configuration id. The id is the hash of the values, so it stays the same when the space grows ([ADR 0005](../adr/0005-a-configuration-is-named-by-the-hash-of-its-values.md)). To run one configuration again, give its id to the test runner: `node --test --test-name-pattern=42373274 round-trip.test.ts` runs only the test whose name holds that id, as pytest runs one parametrized test by its id with `-k`. The values in the name are the whole input of the test, so a program that is not a test runs them again with no lookup.
- **Use a sample for a large space.** `test.each(sample(space, 50, defaultRng(31957)), …)` tests 50 distinct configurations. It lists the grid only when its draws stall and the grid has at most 200,000 indices; a larger grid then throws `SearchSpaceError`. The same seed gives the same rows on each run. `space.size` tells the size of the space before you choose ([Take a sample](../../README.md#take-a-sample)).
- **Conditional factors stop impossible rows.** brotli has no `level`, and gzip has no `quality`. With three flat factors, the grid would hold 3 × 3 × 3 × 4 = 108 rows. Each row would set an option that its algorithm does not read, and 72 rows would repeat the test of another row.

## Variant: test each pair, not each combination

A pairwise covering array holds each pair of levels at least once, in fewer rows than the grid ([README](../../README.md#cover-every-combination-of-t-factors), [ADR 0009](../adr/0009-a-covering-array-covers-every-t-way-combination-in-few-configurations.md)). Change two lines of the program:

```ts
import { SearchSpace, coveringArray } from '@zukhruf/search-space';

void test.each(coveringArray(space, { strength: 2 }), (configuration) => {
```

Output (the durations change from run to run):

```
✔ deflate level 9, 64 KiB of repeated text (feda289d) (1.345309ms)
✔ brotli quality 4, one byte (9fd06740) (0.224311ms)
✔ brotli quality 11, 64 KiB of repeated text (50f49405) (1.64312ms)
✔ deflate level 1, 64 KiB of random bytes (2ae29802) (0.922546ms)
✔ deflate level 6, empty (b6d43b69) (0.114361ms)
✔ brotli quality 11, 64 KiB of random bytes (a9ae13ab) (7.802541ms)
✔ brotli quality 11, empty (048f4bc9) (0.115031ms)
✔ gzip level 9, empty (143a962b) (0.202011ms)
✔ deflate level 6, one byte (508d615e) (0.128911ms)
✔ gzip level 6, 64 KiB of repeated text (57f9c747) (0.343392ms)
✔ gzip level 1, one byte (3ee0b3f2) (0.07567ms)
✔ gzip level 6, 64 KiB of random bytes (878e41a8) (0.900066ms)
✔ brotli quality 0, one byte (5669d0c1) (0.07531ms)
✔ gzip level 9, one byte (bb476c53) (0.05135ms)
✔ brotli quality 0, 64 KiB of repeated text (462013ce) (0.08727ms)
✔ brotli quality 0, 64 KiB of random bytes (e657c444) (0.364802ms)
✔ brotli quality 4, 64 KiB of repeated text (c32395e9) (0.288682ms)
✔ brotli quality 4, 64 KiB of random bytes (bcc6c209) (0.288842ms)
✔ gzip level 1, empty (42373274) (0.06812ms)
✔ gzip level 9, 64 KiB of random bytes (5a08586a) (1.027256ms)
✔ gzip level 1, 64 KiB of repeated text (4813ce1b) (0.172871ms)
✔ brotli quality 0, empty (95b581a1) (0.053701ms)
✔ brotli quality 4, empty (1f39dd5a) (0.04609ms)
✔ brotli quality 11, one byte (d3eb824d) (1.190308ms)
ℹ tests 24
ℹ suites 0
ℹ pass 24
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 116.924219
```

The run has 24 tests, not 36. Each `level` meets each input, and each `quality` meets each input, so no pair is lost. Those are 12 + 12 pairs, and a row holds one of them, so 24 is the fewest rows. A combination of three levels can be missing; `strength: 3` covers each one. The ids are the ids of the grid's rows, so a failed row runs again with the same `--test-name-pattern`.
