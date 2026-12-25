# @zukhruf/random

> **Status: in use.** The eval of relevance-filtering draws from this package, and its tests prove it against NumPy 2.5.4. The decisions are in [ADR 0001](docs/adr/0001-one-package-for-the-generators-of-numpy-random.md).

The generators of `numpy.random` in JavaScript, to the last bit. Use it when a TypeScript port must draw the same numbers as a Python program that seeds NumPy, such as the bootstrap of a benchmark or the split of a dataset.

The package is on npm, so a program outside zukhruf can seed `@zukhruf/evals`' paired bootstrap with it. The words are defined in [CONTEXT.md](CONTEXT.md).

```sh
npm install @zukhruf/random
```

## Use it

```ts
import { RandomState, defaultRng } from '@zukhruf/random';

const generator = defaultRng(42);
generator.integers(0, 10, 5); // [0, 7, 6, 4, 4]
generator.permutation(5); // [0, 3, 4, 1, 2]
generator.choice([10, 20, 30, 40, 50], 2, { replace: false }); // [10, 30]
generator.random(2); // [0.761139701990353, 0.7860643052769538]
generator.choice(10, 3); // [5, 1, 8]
generator.choice([10, 20, 30, 40, 50], 3); // [30, 30, 20]

defaultRng(2n ** 70n + 3n).integers(0, 1000, 3); // [141, 420, 270]

const legacy = new RandomState(42);
legacy.randint(0, 10, 5); // [6, 3, 7, 4, 6]
legacy.randomSample(2); // [0.44583275285359114, 0.09997491581800289]
legacy.choice(3, 4, { p: [0.5, 0.25, 0.25] }); // [0, 0, 0, 1]
```

Each value in the comments is what NumPy 2.5.4 gives for the same calls in the same order (`numpy.random.default_rng(42)`, `numpy.random.RandomState(42)`).

## The parts

`RandomState` moves here from mteb with its name. `NumpyGenerator` becomes `Generator` and `defaultRng`. The other exports are new. Each class keeps the name of its NumPy class, so a reader finds the source of each rule in NumPy.

| Export         | NumPy                                                     | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------- | --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SeedSequence` | `numpy.random.SeedSequence`                               | `new SeedSequence(seed)` mixes the seed into a pool of 4 words of 32 bits. `generateState(nWords)` gives `nWords` words of 32 bits from the pool, as `generate_state(n_words, dtype=np.uint32)` gives them.                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `BitGenerator` | `numpy.random.BitGenerator` (the `bitgen_t` of C)         | An interface: `nextUint32()` gives the next 32 bits of the stream, `nextUint64()` the next 64 bits as a `bigint` (`next_uint64`), and `nextDouble()` gives the next float of 53 bits in [0, 1) by the rule of the bit generator (`next_double`). `Generator` takes any bit generator.                                                                                                                                                                                                                                                                                                                                                                    |
| `PCG64`        | `numpy.random.PCG64`                                      | PCG64 with the XSL-RR output: 128 bits of state, 64 bits for each step. `new PCG64(seed)` or `new PCG64(seedSequence)`. `nextUint32()` gives the low half of a 64-bit output and keeps the high half for the next call, as NumPy keeps it in the bit generator. So two draws that share one generator share that half. `nextUint64()` gives a new 64-bit output, and `nextDouble()` takes the high 53 bits of one; both keep the buffered half for the next `nextUint32()`.                                                                                                                                                                              |
| `MT19937`      | `numpy.random.MT19937`, `_legacy_seeding`                 | The Mersenne Twister. `MT19937.legacy(seed)` seeds it with `init_genrand`, as `RandomState(seed)` seeds it. The seed is from 0 to 2^32 − 1. `nextUint32()` gives the next word, `nextUint64()` two words with the first as the high half, and `nextDouble()` a float of 53 bits in [0, 1) from two words.                                                                                                                                                                                                                                                                                                                                                |
| `Generator`    | `numpy.random.Generator`                                  | `new Generator(bitGenerator)`. `integers(low, high, size)`: `size` integers in [low, high), by Lemire's method on 32-bit draws for a range up to 2^32 and on 64-bit draws above it. `random(size)`: `size` floats of 53 bits in [0, 1), from `nextDouble()`. `shuffle(values)`: shuffles in place, by masked rejection. `permutation(n)` or `permutation(values)`: a shuffled `0 … n − 1`, or a shuffled copy. `choice(a, size)`: `size` items of the array `a`, or of `0 … n − 1` when `a` is `n`, with replacement by `integers(0, n, size)`. `choice(a, size, { replace: false })`: `size` distinct items, by Floyd's algorithm, in a shuffled order. |
| `defaultRng`   | `numpy.random.default_rng`                                | `defaultRng(seed)` is `new Generator(new PCG64(new SeedSequence(seed)))`. `defaultRng()` takes a fresh seed of 128 bits from the operating system.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `RandomState`  | `numpy.random.RandomState`, the legacy generator of NumPy | `new RandomState(seed)` or `new RandomState(mt19937)`. `randomSample(size)` and `uniform(size)`: floats in [0, 1). `randint(low, high, size)`: integers in [low, high), by masked rejection. `choice(a, size)`, `choice(a, size, { p })` and `choice(a, size, { replace: false })`, where `a` is an array, or `n` for `0 … n − 1`. `permutation(n)` and `shuffle(values)`. scikit-learn's `check_random_state(seed)` gives this generator.                                                                                                                                                                                                               |

`random_interval` (masked rejection), `buffered_bounded_lemire_uint32` and `bounded_lemire_uint64` (Lemire's method) of NumPy's `distributions.c` are functions of the package over a `BitGenerator`. The package does not export them. `Generator` and `RandomState` both call the same `random_interval`, as NumPy calls one function with PCG64 or with MT19937.

## Seeds

A seed is a `number` or a `bigint`, from 0 up. A `bigint` gives the stream of a seed above 2^53, which a `number` cannot hold. NumPy takes an int of any size. Only `defaultRng` works without a seed: each `defaultRng()` gives other draws, so give a seed when a run must repeat. A seed of `undefined` is no seed, as `None` is in NumPy.

- A negative seed throws a `RangeError`, as NumPy raises a `ValueError` ("expected non-negative integer").
- A `number` that is not an integer, such as `1.5`, throws a `TypeError`, as NumPy raises a `TypeError`.
- A seed of `RandomState` or of `MT19937.legacy` above 2^32 − 1 throws a `RangeError`, as NumPy raises a `ValueError` ("Seed must be between 0 and 2\*\*32 - 1").

Both copies of the port today give the stream of `default_rng(4294967295)` for the seed −1 (`BigInt(-1) & MASK32` in `pool`), where NumPy raises a `ValueError`. The package fixes this, and a test proves the fix.

## Limits

The package ports the calls that its users make, and no more. A call outside its proven paths throws a `RangeError` or a `TypeError`, or TypeScript refuses it, so the package never gives numbers that NumPy does not give:

- `Generator.integers` takes a range `high − low` of at most 2^53, the largest range whose integers a `number` holds exactly; above it, it throws a `RangeError` that names 2^53, where NumPy draws any `int64` range. It reads the range as a `bigint`, so `integers(-1, 2 ** 53, size)`, a range of 2^53 + 1 that `high - low` in numbers rounds to 2^53, throws. `RandomState.randint` takes a range of at most 2^32. NumPy uses 64-bit draws above that range. Both take `low` and `high` from −2^53 to 2^53 and throw a `RangeError` for a bound outside them, where NumPy takes any `int64`, because a `number` does not hold each integer there. A bound that is not an integer truncates toward zero, as NumPy casts it to `int64`, so `randint(0, 0.5, 1)` throws `high <= 0`. A NaN or infinite bound throws a `RangeError` with NumPy's message. A range of 0 or less throws, as NumPy raises `ValueError: low >= high`. When `low` is 0, NumPy says `high <= 0`, and `Generator.integers` and `RandomState.randint` say it too. `RandomState.randint` throws for both today. `NumpyGenerator.integers` does not: `integers(5, 5, 1)` gives `[5]`, and a range above 2^32 gives numbers that NumPy does not give. Both throw in the package. `Generator.integers` and `RandomState.randint` of size 0 give `[]` for all bounds, as NumPy does.
- `Generator.choice` takes a population of at most 2^53, the range of `integers`, with or without replacement. Without replacement, it uses Floyd's algorithm only. A population above 10,000 with a size above a 50th of it throws, because NumPy shuffles the tail of a permutation there. A size above the population throws, as NumPy raises a `ValueError`. A population of 0 or less with a size above 0 throws, as NumPy raises a `ValueError`.
- Each method that takes a size, `SeedSequence.generateState` too, takes an integer from 0 up. A negative size throws a `RangeError`, and a size such as `1.5` or NaN throws a `TypeError`, as NumPy raises a `ValueError` and a `TypeError`. Without replacement, `choice` first compares the size without its fraction, as NumPy does: `choice(5, 6.5, { replace: false })` throws the `RangeError` of a larger sample. A refused call takes no word of the stream; NumPy draws first when `choice` without replacement refuses a fractional size.
- `choice` without replacement throws a `TypeError` for a size of NaN, as each other method does. NumPy raises a `ValueError` there on x86-64, from a cast to `int64` that C does not define. An infinite size throws a `RangeError`, as NumPy raises a `ValueError`: `Infinity` is a larger sample, where NumPy on x86-64 says `negative dimensions are not allowed`, and `-Infinity` is a negative size.
- `choice(n, …)` and `permutation(n)` take an `n` that is an integer: `2.5` throws a `RangeError`, as NumPy raises. `permutation` of a negative `n` gives `[]`, as NumPy does.
- A `number` does not tell `1.0` from `1`, or `-0.0` from `0`. NumPy refuses the floats `1.0` and `-0.0` as a size or as `n`, and the port reads them as the integers.
- An array of JavaScript holds at most 2^32 − 1 items. A draw of a larger size, or a `permutation(n)` of a larger `n`, throws a `RangeError`, where NumPy asks for the memory. `RandomState.choice` of `n` without replacement makes that permutation first, so it has the same limit on `n`.
- `Generator.choice` has no `p`: its options type, `GeneratorChoiceOptions`, is `{ replace?: boolean }`. `RandomState.choice` takes `p` only with replacement: its options type, `RandomStateChoiceOptions`, does not let `p` and `replace: false` go together. TypeScript refuses these calls, so they do not throw.
- `RandomState.uniform` takes no `low` and no `high`: it gives the same floats as `randomSample`.

## What it does not do

| What                                                                                                                                                       | Trigger                                             |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| other distributions, such as `normal` and `binomial`                                                                                                       | a user draws from that distribution                 |
| other bit generators: `Philox`, `SFC64`, `PCG64DXSM`, `MT19937` from a `SeedSequence`                                                                      | a user draws from that bit generator                |
| `Generator.integers` and `Generator.choice` above 2^53, `RandomState.randint` above 2^32, and a bound of `integers` or `randint` below −2^53 or above 2^53 | a user draws such a range or passes such a bound    |
| `Generator.choice` with `p`, or by the tail shuffle                                                                                                        | a user calls it                                     |
| a global generator, such as `numpy.random.seed` and `numpy.random.randint`                                                                                 | none: a user always holds its generator (NEP 19)    |
| a `Generator` from a `SeedSequence` of many words, or `spawn`                                                                                              | a user seeds with a list of ints or spawns children |

## Proof

The package draws as NumPy 2.5.4 draws, bit for bit. `src/fixtures/generate.py` writes `src/fixtures/expected.json` with NumPy 2.5.4:

```sh
uv run --no-project --with numpy==2.5.4 python -I packages/random/src/fixtures/generate.py
```

`src/random.golden.test.ts` reads it:

- the words of `SeedSequence.generateState`, `PCG64` and `MT19937.legacy`;
- the draws of `RandomState`, from a seed and from an `MT19937`: the `numpy` cases of mteb's golden fixture, choices from an array with `p` and without replacement, and the draws of size 0 that draw nothing: no items of an empty array, and `randint` of size 0 with `low` equal to `high`, with `low` above `high` and with a range of 2^33. A `randint` of 3 integers after them gives NumPy's integers, so the stream did not move. Also `randint` with float bounds, from −2^53, and up to 2^53, and the empty `permutation` of a negative `n`;
- the draws of `Generator`, from `defaultRng` and over `MT19937.legacy`: the `generator_cases` of mteb's golden fixture, the integers of `default_rng(31957)` and of `default_rng(2^40 + 5)` that both copies tested, the `bigint` seed 2^70 + 3, and the ranges 1, 2^32 − 1 and 2^32; the 64-bit draws of the ranges 2^32 + 1 to 2^53, from two seeds, over `MT19937.legacy`, between 32-bit draws that keep their buffered half, and a range of ⌈2^64 / 2049⌉ whose draw Lemire's method rejects; the choices of 2^32 + 1 to 2^53 items, with and without replacement; the integers of float bounds, from −2^53 and up to 2^53; the empty `permutation` of a negative `n`; the floats of `random`, also between 32-bit draws on one generator, which keep their buffered half; and the choices with replacement of `n` and of an array, for `n` from 1 to 2^32, as the Venn port draws them (`venn/heads/family.py:262`, `venn/outcomes.py:262`);
- the refusals: each call for which NumPy raises throws here, a `ValueError`, an `OverflowError`, an `IndexError` or an `AxisError` as a `RangeError` with NumPy's message, and a `TypeError` as a `TypeError` with a message of the port, with each integer seed as a `number` and as a `bigint`. `RandomState.choice` refuses the weights `p` that NumPy refuses: a length other than `a`'s, a NaN, a negative weight, or a sum that is not 1 within the square root of the epsilon of the float type of `p` (`float32` for a `Float32Array`).

`src/proven-paths.test.ts` proves that two generators of `defaultRng()` give different draws, and that the calls outside the proven paths throw a `RangeError`, where NumPy gives numbers: a `Generator.integers` range of 2^53 + 1 and of 2^53 + 2, a `Generator.choice` of 2^53 + 2 items with and without replacement, a `RandomState.randint` range of 2^32 + 1, `RandomState.randint` and `Generator.integers` from 2^53 to 2^53 + 4 and from −2^53 − 4 to −2^53, and a choice of more than a 50th of a population above 10,000 (201 of 10,001). It also proves the `TypeError` of a choice without replacement of a NaN size, and the `RangeError` of an infinite size.

## Who uses each part

| User                                                                                                           | Part                                                          | Place                                                                                      |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| relevance-filtering eval, topic bootstrap                                                                      | `Generator.integers`, through the `randomIndex` of statistics | `topicBootstrap` of `packages/information-filtering/relevance-filtering/eval/bootstrap.ts` |
| relevance-filtering eval, article weights                                                                      | `Generator.integers`                                          | `articleWeights` of `packages/information-filtering/relevance-filtering/eval/bootstrap.ts` |
| relevance-filtering eval, random labels                                                                        | `Generator.integers`                                          | `randomLabels` of `packages/information-filtering/relevance-filtering/eval/daily.ts`       |
| zukhruf `@zukhruf/evals`, the resamples of `compareRuns` and `decideRuns`, one generator for each verdict      | `defaultRng`, `Generator.integers`                            | `seededComparison` in `packages/evals/src/ranking/paired-runs.ts`                          |
| semantic-layer proposal-chunks eval, the resamples of `PairedPermutation` of `@zukhruf/statistics` (seed 4799) | `defaultRng`, `Generator.integers`                            | `packages/warehouse/eval/proposal-chunks/score.ts`                                         |

`@zukhruf/statistics` does not depend on this package. Its `IidBootstrap` takes a `randomIndex` function, and each user gives `(n) => generator.integers(0, n, 1)[0]`.

## Documentation

**Recipes**

- [Give a bootstrap the draws of a NumPy program](./docs/recipes/bootstrap-with-the-draws-of-numpy.md)

**Decisions**

- [ADR 0001: one package for the generators of numpy.random, reached through a workspace path](docs/adr/0001-one-package-for-the-generators-of-numpy-random.md)
