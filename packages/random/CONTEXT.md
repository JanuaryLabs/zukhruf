# Random

> This glossary goes with [README.md](README.md).

A Python program that seeds NumPy draws the same numbers on each run. A TypeScript port of that program gives the same results only when it draws the same numbers. This context holds the generators of `numpy.random` that do this.

## Language

**Seed**:
An integer from 0 up that starts a stream. Here it is a `number` or a `bigint`. The user gives it, or `defaultRng()` takes a fresh one of 128 bits from the operating system.
_Avoid_: entropy (the word of `SeedSequence` for its input, which NumPy also takes as a list)

**Stream**:
The numbers that one generator gives, in order, from one seed. Two generators with the same seed give the same stream.

**Draw**:
One call that takes numbers from a stream, such as `integers(0, 10, 5)`. Each draw takes the next numbers. So the order of the draws changes the results.
_Avoid_: sample (a sample is the result of a draw from a population)

**Population**:
The items that one `choice` draw takes from: the items of the array `a`, or the integers 0 … `a` − 1 when `a` is a number, as NumPy's [`Generator.choice`](https://numpy.org/doc/stable/reference/random/generated/numpy.random.Generator.choice.html) takes them from `np.arange(a)`. Its size is the length of `a`, or `a` itself (`popSize` in `src/generator/generator.ts` and `src/generator/random-state.ts`). `Generator.choice` and `RandomState.choice` both take a population.

**Seed sequence**:
The rule that mixes a seed into the first state of a bit generator, as NumPy's `SeedSequence` does. A small seed and a large seed both give a full state.

**Bit generator**:
The object that gives the raw bits of a stream: 32 bits for each call, 64 bits for each call (`nextUint64`, as NumPy's `next_uint64`), or a float of 53 bits in [0, 1). Each bit generator makes that float by its own rule, as NumPy's `next_double` does. PCG64 and MT19937 are bit generators. A bit generator gives no integers in a range and no floats of other distributions.
_Avoid_: RNG, PRNG (they do not separate the bits from the draws)

**Generator**:
The object that turns the bits of one bit generator into draws: integers in a range, floats in [0, 1), shuffles, permutations and choices. NumPy's `default_rng(seed)` gives a generator over PCG64.

**Legacy generator**:
NumPy's `RandomState`: MT19937 with its own seeding and its own draws. NumPy keeps its stream the same in each version (NEP 19). scikit-learn uses it.
_Avoid_: old generator

**Buffered half**:
The high 32 bits of the last 64-bit output of PCG64. The next 32-bit call takes it before PCG64 steps again. A float takes a new 64-bit output and keeps the buffered half. The buffered half is part of the bit generator, so all draws on one generator share it.

**Lemire's method**:
The rule that gives an integer in a range from one draw with one multiplication, and draws again only for a few values: 32-bit draws for a range up to 2^32, and 64-bit draws for a range up to 2^53. `Generator.integers` and `Generator.choice` use it.

**Masked rejection**:
The rule that gives an integer from 0 to a maximum: it keeps the low bits of a draw that cover the maximum, and draws again when the value is above the maximum. `shuffle` (NumPy's `random_interval`) and `RandomState.randint` use it.

**Floyd's algorithm**:
The rule that draws `k` distinct indices of `n` with `k` draws, and no list of all `n` indices. `Generator.choice` without replacement uses it, and then shuffles the result. `Generator.choice` with replacement uses Lemire's method through `integers`.

**Proven path**:
A call, with the sizes and the ranges of its arguments, that the golden test proves against NumPy 2.5.4. A call outside the proven paths throws a `RangeError` or a `TypeError`, or TypeScript refuses it.
_Avoid_: supported (a call that throws is not a call that NumPy refuses)
