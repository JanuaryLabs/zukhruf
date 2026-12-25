# @zukhruf/search-space

> **API accepted 2026-12-15.** Ezz accepted the ADRs in [docs/adr](docs/adr).

A typed search space of settings: the factors, the levels that each factor may take, and the reason each level is there. The space says which combinations are legal and how many there are. A design chooses which of them to run: `grid` gives every legal combination in a fixed order and the combination at any index, `sample` gives a random sample of combinations, and lists only a small grid, `coveringArray` gives few combinations that hold every combination of t factors, `screening` gives few runs that show which factors matter, `fractional` gives a balanced part of the grid, `responseSurface` gives the corners, faces and centre of each range, and `neighbourhood` gives each change of one factor of a configuration. `runs` puts a design in a random order, with replicates, repeats and blocks. Use it to choose the settings of a system (a retrieval pipeline, a model, a service) by an experiment instead of by a guess.

The words are defined in [CONTEXT.md](CONTEXT.md). The method behind the package, design of experiments, is explained in [docs/design-of-experiments.md](docs/design-of-experiments.md).

Install it with `npm install @zukhruf/search-space`.

## Declare a space

Each factor lists its levels. Each level names its **source**: the document, the code line or the default of a leading tool that made it worth trying ([ADR 0003](docs/adr/0003-every-level-names-the-source-that-put-it-in-the-space.md)). A level may own factors that exist only when that level is chosen, such as the depth of a reranker that is on; two levels of one factor may each own a factor of the same name ([ADR 0002](docs/adr/0002-a-conditional-factor-lives-on-the-level-that-enables-it.md)).

```ts
import { SearchSpace } from '@zukhruf/search-space';

const space = new SearchSpace({
  reranker: [
    { value: 'off', source: 'recall without a reranker' },
    {
      value: 'minilm-l6',
      source: 'Xenova/ms-marco-MiniLM-L-6-v2, recall today (reranker.ts:70)',
      factors: {
        depth: [
          { value: 40, source: 'recall today (recall-command.ts:37)' },
          { value: 100, source: 'Vespa global-phase rerank-count default' },
        ],
      },
    },
  ],
  rrfK: [
    { value: 60, source: 'Cormack, Clarke & Büttcher, SIGIR 2009' },
    { value: 2, source: 'Qdrant DEFAULT_RRF_K' },
  ],
});
```

The type of a configuration follows from the declaration. `depth` exists only beside `reranker: 'minilm-l6'`:

```ts
type Values =
  | { reranker: 'off'; rrfK: 60 | 2 }
  | { reranker: 'minilm-l6'; depth: 40 | 100; rrfK: 60 | 2 };
```

## Count the space and check values

```ts
space.size; // { kind: 'exact', count: 6n }: (1 + 2) × 2

space.contains({ reranker: 'off', rrfK: 60 }); // true
space.contains({ reranker: 'off', depth: 40, rrfK: 60 }); // false: depth exists only beside 'minilm-l6'
```

`space.size` is computed, not counted, so a space of 100,000 configurations costs nothing to measure. Its `kind` tells an exact count from an upper bound: `exact` with no ban; `atMost` when bans make holes; `infinite` when a float range has no step ([ADR 0006](docs/adr/0006-the-space-says-what-is-legal-and-a-design-chooses-what-to-run.md)). The `count` is a `bigint`, so it stays exact above 2^53: three int ranges of a million values each hold about 10^18 configurations. `space.contains(values)` is true when the values choose one level of each factor that exists under the chosen levels, give each range a number it holds, hold no other name, and match no ban.

## Declare a numeric factor as a range

A numeric factor can be a range instead of a list of levels ([ADR 0007](docs/adr/0007-a-numeric-factor-may-be-a-range.md)). The fields are Optuna's: `low` and `high` (both inside the range), and `step` or `log`, not both. A range has one `source`.

```ts
const serving = new SearchSpace({
  batch: {
    type: 'int',
    low: 1,
    high: 256,
    log: true,
    source: 'vLLM max_num_seqs default 256',
  },
  cores: { type: 'int', low: 2, high: 16, step: 2, source: 'c7i sizes' },
  temperature: {
    type: 'float',
    low: 0,
    high: 1,
    step: 0.1,
    source: 'OpenAI API range',
  },
  learningRate: {
    type: 'float',
    low: 1e-5,
    high: 1e-1,
    log: true,
    source: 'Bengio 2012, section 3.1',
  },
});

serving.size; // { kind: 'infinite' }: learningRate has no step
```

- An `int` range with no step, or with `log`, holds every integer from `low` to `high`. `log` changes only how a sample draws it: on a log scale, as Optuna's `IntDistribution(log=True)` does, so a sample of `1` to `1024` draws about half its values at or below 32.
- A range with a `step` holds `low`, `low + step`, …, `high`. `high − low` must be a whole number of steps.
- A `float` range with no step is continuous. A sample draws it evenly, or evenly on a log scale when `log` is set. `grid(space)` refuses it and names the factor: give it a step to put it in a grid. A grid tries only values that someone declared.
- A value of a range factor is a `number`. `space.contains` accepts a value on a step within `1e-8` of a step, as Optuna does, and `space.configuration` changes it to the step's exact value. So `0.1 + 0.2` and the grid's `0.3` are one configuration with one id.

## Ban a combination

Some combinations cannot run, although neither factor owns the other. A ban names them ([ADR 0008](docs/adr/0008-a-ban-forbids-a-combination-of-values.md)):

```ts
const svm = new SearchSpace(
  {
    penalty: [
      { value: 'l1', source: 'liblinear' },
      { value: 'l2', source: 'liblinear' },
    ],
    loss: [
      { value: 'hinge', source: 'liblinear' },
      { value: 'squared_hinge', source: 'liblinear' },
    ],
  },
  {
    bans: [
      {
        when: { penalty: ['l1'], loss: ['hinge'] },
        source: 'liblinear: l1 with hinge is not supported',
      },
    ],
  },
);

svm.size; // { kind: 'atMost', count: 4n }: 3 legal, and one hole
svm.contains({ penalty: 'l1', loss: 'hinge' }); // false
```

- A ban matches a configuration that holds every factor of `when` with a value that its clause accepts. Two bans make an "or".
- A clause is a list of values, or bounds for a range: `{ gt, gte, lt, lte }`, such as `batch: { gt: 128 }`. The type of each clause follows from the factor's declaration: a factor of levels takes a list of its own values; a range with a step, or an `int` range, takes a list of numbers or bounds; a continuous range takes bounds only. A name declared under two levels of one factor takes the clauses of either declaration. So `penalty: ['l3']` and `penalty: { gt: 1 }` do not compile.
- A ban on a factor that a configuration does not hold does not match it.
- Each ban needs a `source`, as each level does.
- With a ban, `size` is `atMost`: the count includes the holes. The grid skips the holes, and `sample` rejects banned draws. `space.bans` gives the bans as data, so a design can apply them while it builds its runs.

## List the grid

```ts
import { grid } from '@zukhruf/search-space';

const design = grid(space);
design.length; // 6

for (const configuration of design) {
  configuration.values; // { reranker: 'off', rrfK: 60 }, then { reranker: 'off', rrfK: 2 }, …
}

design.at(4).values; // { reranker: 'minilm-l6', depth: 100, rrfK: 60 }
```

`grid(space)` is the full factorial design. The space holds what is legal; a design chooses what to run ([ADR 0006](docs/adr/0006-the-space-says-what-is-legal-and-a-design-chooses-what-to-run.md)). The grid is ordered by declaration, and the last factor changes fastest, as scikit-learn's `ParameterGrid` decodes an index ([ADR 0004](docs/adr/0004-the-grid-is-ordered-by-declaration-and-decoded-by-index.md)). `length` is the index range of `at(i)`, from 0 to `length − 1`. An index is a `number`, so `grid(space)` throws `SearchSpaceError` for a space of more than `Number.MAX_SAFE_INTEGER` (2^53 − 1) configurations; a sample still draws from it. `design.size` is the space's size, and it is never `infinite`.

## Take a sample

```ts
import { defaultRng } from '@zukhruf/random';
import { sample } from '@zukhruf/search-space';

const configurations = sample(space, 20, defaultRng(31957));
```

`sample(space, n, random)` is the random design. It draws each factor's level with equal chance, then the factors of the chosen level, as ConfigSpace and Optuna do. A range draws one of its steps with equal chance; a continuous range draws evenly in `[low, high]`; a range with `log` draws evenly in log space, and an `int` range with `log` then rounds to an integer, as Optuna does. Thus a level that owns many factors does not get most of the draws: in the space above, `reranker: 'off'` is in about half of the draws, not in 2 of 6. The sample holds no configuration twice. It lists the grid only when its draws stall: when 1,000 draws in a row add no configuration, a finite space of at most 200,000 grid indices gives the rest from the configurations not yet chosen, in a random order, and a larger finite space throws `SearchSpaceError`. An infinite space (a continuous range) then draws only the levels whose factors hold a continuous range, because only those give new configurations; when 1,000 of those draws in a row add none, it throws `SearchSpaceError`. Each error names the source of each ban. When `n` is at least the size of the space, the sample is the whole space, in a random order. `random` is any object with `integers(low, high, size)` (integers in `[low, high)`), `random(size)` and `permutation(n)`, the methods of `@zukhruf/random`'s `Generator`; the package imports no random generator of its own.

## Cover every combination of t factors

```ts
import { SearchSpace, coveringArray, grid } from '@zukhruf/search-space';

const client = new SearchSpace(
  {
    http: [
      { value: '1.1', source: 'RFC 9112' },
      { value: '2', source: 'RFC 9113' },
      { value: '3', source: 'RFC 9114' },
    ],
    tls: [
      { value: 'off', source: 'plain text inside a private network' },
      { value: '1.2', source: 'RFC 5246' },
      { value: '1.3', source: 'RFC 8446' },
    ],
    proxy: [
      { value: 'none', source: 'a direct connection' },
      { value: 'http', source: 'RFC 9110 CONNECT' },
      { value: 'socks5', source: 'RFC 1928' },
    ],
    compression: [
      { value: 'none', source: 'identity' },
      { value: 'gzip', source: 'RFC 1952' },
      { value: 'br', source: 'RFC 7932' },
    ],
  },
  {
    bans: [
      {
        when: { http: ['3'], tls: ['off', '1.2'] },
        source: 'RFC 9001: QUIC, under HTTP/3, uses TLS 1.3',
      },
    ],
  },
);

[...grid(client)].length; // 63
coveringArray(client, { strength: 2 }).length; // 13
coveringArray(client, { strength: 3 }).length; // 33
```

`coveringArray(space, { strength })` is the covering array design ([ADR 0009](docs/adr/0009-a-covering-array-covers-every-t-way-combination-in-few-configurations.md)). Every combination of `strength` levels that a legal configuration can hold is in at least one configuration of the result. Most bugs show only with two or three settings together, so a covering array finds them with far fewer configurations than the grid. `strength: 2` is pairwise. `strength: 1` puts each level of each factor in at least one configuration.

- [covertable](https://github.com/walkframe/covertable) builds the rows with the AETG greedy algorithm. The package writes no generator of its own.
- Bans apply while the rows are built. A grid with the banned rows removed can lose the only row that holds a legal pair.
- A conditional factor gets an extra "not present" level, tied to the level that owns it (PICT's dummy-value technique). So a pair with a conditional factor is covered only beside a level that owns it.
- A range with a `step` gives its values. A continuous range throws `SearchSpaceError`, as in `grid`.
- `strength` is a whole number from 1 to the number of factors.
- The same space and strength give the same configurations, so a failed configuration can be found again.
- The result is not the smallest covering array. AETG is greedy: for 4 factors of 3 levels, it gives 13 configurations, and the smallest pairwise array holds 9.

## Screen the factors

```ts
import { defaultRng } from '@zukhruf/random';
import { SearchSpace, screening } from '@zukhruf/search-space';

const serving = new SearchSpace({
  runtime: [
    { value: 'node', source: 'Node.js 24' },
    { value: 'bun', source: 'Bun 1.3' },
  ],
  workers: {
    type: 'int',
    low: 1,
    high: 4,
    source: 'cores of the smallest host',
  },
  pool: [
    { value: 5, source: 'pg-pool default' },
    { value: 10, source: 'HikariCP default' },
    { value: 20, source: 'twice the cores' },
    { value: 50, source: 'pgbouncer default_pool_size × 2' },
    { value: 100, source: 'Postgres max_connections default' },
    { value: 200, source: 'a load-test ceiling' },
  ],
});

screening(serving, { random: defaultRng(7) }).length; // 12 of the grid's 48: each pool twice, each pair of factors crossed evenly
```

`screening(space, { random, runs })` is the main-effects screening design ([ADR 0013](docs/adr/0013-a-screening-design-is-a-balanced-strength-2-array-built-by-search-per-branch.md)). It answers the first question of an experiment, "which factors change the response at all?", in few runs. Each level of each factor appears equally often, and each pair of factors is crossed as evenly as the run size allows, so the effect of each factor can be read on its own. Use it before `fractional` or `responseSurface`, to drop the factors that do not matter.

- The rows come from Xu's (2002) J2 search, as JMP builds its screening design: one balanced column at a time, with level swaps that bring the column closer to an orthogonal array. With only two-level factors, the result is a Plackett-Burman design.
- The run size is the smallest multiple of every pair's product of level counts that is at least 1 + Σ(levels − 1), the main-effect parameters. When that is more than twice the parameters, the run size is the smallest multiple of the level counts, and the array is nearly orthogonal. `runs` sets it for a flat space.
- When the run size can hold an orthogonal array, the whole design is searched again until it is one, up to a fixed amount of work, and the best is kept. For the seven arrays the tests check, of 8 to 24 runs, 279 of 280 designs (40 seeds each) reached the orthogonal array, in at most 0.6 s ([ADR 0013](docs/adr/0013-a-screening-design-is-a-balanced-strength-2-array-built-by-search-per-branch.md)). A larger space can still miss it, and then takes up to about a second. Every design is balanced, and its main-effects model has full rank.
- A range takes two levels, `low` and `high`, so a continuous range works.
- No row matches a ban, and the run size never grows, as in JMP, SAS and AlgDesign. When bans leave no balanced array at the run size, the design is the D-optimal pick of that many rows the bans allow (Fedorov's exchange, as AlgDesign's `optFederov`), in grid order: balance gives way, and the main-effects model keeps full rank.
- Bans that leave a main effect inestimable on every row they allow, such as two bans that make two factors always equal, throw `SearchSpaceError` before any search, naming those factors and the bans that name them. No run size can fix it; change the bans or drop a factor. Bans that tie so many factors together that the check cannot settle it in a bounded walk of their grid throw `SearchSpaceError` too.
- The design is built per branch, as `fractional` is. Branches come in grid order, then rows in the order of the array.
- All randomness comes from `random`; the same space and seed give the same configurations.

## Read the main effects

```ts
import { defaultRng } from '@zukhruf/random';
import { mainEffects } from '@zukhruf/search-space/analysis';

// serving: the space of "Screen the factors"
const design = screening(serving, { random: defaultRng(7) });
// A stand-in for a measured p99 latency in ms: more workers and Bun are faster, the pool does not matter.
const noise = defaultRng(1).random(design.length);
const responses = design.map((configuration, index) => ({
  configuration,
  value:
    80 -
    5 * configuration.values.workers +
    (configuration.values.runtime === 'bun' ? -3 : 3) +
    4 * noise[index]!,
}));

const [effects] = mainEffects(serving, responses);
effects.mean.estimate; // 69.6
effects.factors.map(({ name, levels }) => [
  name,
  levels.map(({ value, effect }) => [value, effect.estimate, effect.interval]),
]);
// runtime  node 2.9 [2.3, 3.5], bun −2.9 [−3.5, −2.3]
// workers  1 8.3 [7.7, 8.9], 4 −8.3 [−8.9, −7.7]
// pool     5 0.8 [−0.6, 2.2] … 200 0.5 [−0.9, 1.8]: every interval holds 0
```

`mainEffects(space, responses, { level })` reads a screen ([ADR 0015](docs/adr/0015-main-effects-are-estimated-in-the-package-analysis-module.md)). It comes from the subpath `@zukhruf/search-space/analysis`. Each response is a configuration and its measured value; replicates are several responses of one configuration.

- An effect is how far a level moves the response from the branch's mean. In a balanced orthogonal array, it is the level's mean less the grand mean. An interval that holds 0 says the runs cannot tell that level from the mean.
- The fit is least squares on sum-coded factors (`LeastSquares` of `@zukhruf/statistics`, checked against statsmodels): each factor of the values the responses hold has L − 1 columns, and the reference level, the last, gets −Σ of the others' effects. The intervals are t intervals at `level`, 0.95 by default.
- Each branch gets its own model, in grid order; a branch with no response is left out. `branch` gives its fixed levels, `{}` for a flat space.
- A factor declared with one level has no effect to estimate, so it is left out of `factors`.
- It throws `SearchSpaceError` when the runs cannot separate the effects of some factors (it names the later of them), or hold one value of a factor that declares two or more, and `RangeError` when the runs are fewer than the parameters or leave no residual degrees of freedom: replicate the design.

## Run a balanced part of the grid

```ts
import { SearchSpace, fractional, grid } from '@zukhruf/search-space';

const serving = new SearchSpace({
  runtime: [
    { value: 'node', source: 'Node.js 24' },
    { value: 'bun', source: 'Bun 1.3' },
  ],
  workers: {
    type: 'int',
    low: 1,
    high: 4,
    source: 'cores of the smallest host',
  },
  pool: [
    { value: 5, source: 'pg-pool default' },
    { value: 10, source: 'HikariCP default' },
    { value: 20, source: 'twice the cores' },
    { value: 50, source: 'pgbouncer default_pool_size × 2' },
    { value: 100, source: 'Postgres max_connections default' },
    { value: 200, source: 'a load-test ceiling' },
  ],
});

[...grid(serving)].length; // 48
fractional(serving, { reduction: 2 }).length; // 24: each runtime 12 times, each worker count 6 times, each pool 4 times
```

`fractional(space, { reduction })` is the fractional factorial design ([ADR 0011](docs/adr/0011-a-fractional-design-is-a-generalized-subset-of-each-branch.md)). It runs about `1 / reduction` of the grid. Inside each branch, each level of each factor appears equally often, or nearly so, so the main effect of each factor can still be estimated. It suits a space where the full grid costs too much.

- The rows come from a generalized subset design (GSD), ported from pyDOE3's `gsd`. GSD works for any level counts, not only two levels. The same levels and `reduction` give the same rows as pyDOE3's first subset.
- The design is built per branch. A branch is one level of each factor that owns factors; inside a branch, the space is flat. Each branch gets its own subset, so no branch is skipped. A level that owns no factors, such as `reranker: 'off'`, is a branch too.
- A branch is exactly balanced when `reduction` divides the level count of each of its factors. Otherwise, it is near-balanced, as in pyDOE3.
- A branch with a grid smaller than `reduction`, or that GSD cannot divide, is taken whole.
- A ban drops the configurations that it matches. GSD has no constraints, so balance is lost only where a ban is.
- A range with a `step` gives its values. A continuous range throws `SearchSpaceError`, as in `grid`.
- `reduction` is a whole number of at least 2. The same space and `reduction` give the same configurations.
- GSD is described in a patent, US9746850 B2. [ADR 0011](docs/adr/0011-a-fractional-design-is-a-generalized-subset-of-each-branch.md) records it and the decision to port GSD.

## Find the best value inside a range

```ts
import { SearchSpace, responseSurface } from '@zukhruf/search-space';

const serving = new SearchSpace({
  runtime: [
    { value: 'node', source: 'Node.js 24' },
    { value: 'bun', source: 'Bun 1.3' },
  ],
  batch: {
    type: 'int',
    low: 1,
    high: 256,
    log: true,
    source: 'vLLM max_num_seqs default 256',
  },
  timeout: { type: 'float', low: 0.5, high: 10, source: 'p99 latency budget' },
});

responseSurface(serving, { design: 'face-centered' }).length; // 18: 9 points for each runtime
```

`responseSurface(space, { design })` is the response-surface design ([ADR 0012](docs/adr/0012-a-response-surface-design-runs-the-corners-faces-and-centre-of-each-range.md)). The best value of a numeric setting is often inside its range, not at an edge. Batch size, concurrency and a timeout are examples. The design runs a few points of each range: enough to fit a quadratic model of the response and find its peak. Fitting the model stays your job.

- Each range takes a coded value: −1 is `low`, +1 is `high` and 0 is the middle. The middle is the geometric mean when the range has `log`; above, the middle batch is 16.
- `'face-centered'` is the face-centred central composite design (CCF): the 2^k corners, the 2k face centres and one centre point. All points are inside `[low, high]`. For 2 ranges it gives 9 points, for 3 ranges 15.
- `'box-behnken'` is the Box-Behnken design: for each pair of ranges, the four ±1 combinations with the other ranges at 0, then one centre point. It needs at least 3 ranges. For 3 ranges it gives 13 points.
- Factors that are not ranges are crossed: the design runs once for each combination of their levels, over the ranges in that combination.
- A stepped or `int` range snaps each point to the nearest legal value. When the middle falls between two steps, it takes the step above. Two points that snap to one value give one configuration.
- A continuous range works: the design needs only three values of it.
- There is one centre point, not the 4 of rsm and pyDOE3. To repeat a point, use `runs(…, { repeats })`.
- A ban drops the points that it matches.
- The points match pyDOE3 1.6.2 `ccdesign(k, face = "ccf")` and `bbdesign(3)` as sets, without the repeated centre points.

## Probe around a configuration

```ts
import { neighbourhood } from '@zukhruf/search-space';

// serving: the space of "Screen the factors"
const winner = serving.configuration({ runtime: 'bun', workers: 4, pool: 20 });

neighbourhood(serving, winner).length; // 7: runtime node, workers 3, and the 5 other pools
```

`neighbourhood(space, configuration)` is the one-factor-at-a-time design around a configuration ([ADR 0014](docs/adr/0014-a-neighbourhood-design-changes-one-factor-of-a-chosen-configuration.md)). After an experiment has a winner, it answers "does any single change to the winner do better?". Each configuration of the result changes one factor of the winner.

- A factor of levels takes each of its other levels, in declared order, as ConfigSpace's one-exchange neighbourhood does.
- A range with a `step`, or an `int` range, takes the step below and the step above, as Dakota's `centered_parameter_study` does with one step. A step past a bound is left out; above, `workers` is at its `high`, so only 3 is in the result.
- A continuous range has no next step and throws `SearchSpaceError`. Give it a `step`.
- A level that owns factors starts them at their first level, or a range at its `low`. The factors of the old level are dropped.
- A neighbour that a ban matches is left out, and the configuration itself is not in the result.
- The factors come in grid order. The result has no randomness.

## Order the runs

```ts
import { defaultRng } from '@zukhruf/random';
import { grid, runs } from '@zukhruf/search-space';

const list = runs([...grid(space)], {
  randomize: defaultRng(31957),
  replicates: 3,
  repeats: 2,
  blocks: ['laptop', 'server'],
});

for (const run of list) {
  run.configuration; // the configuration to measure
  run.order; // 0, 1, 2, … : the position in the list
  run.standardOrder; // the position of the configuration in the design
  run.replicate; // 0, 1 or 2
  run.repeat; // 0 or 1
  run.block; // 'laptop', then 'server'
}
```

`runs(configurations, options)` turns the output of a design into the list of runs to carry out. It follows Fisher's three rules ([docs/design-of-experiments.md](docs/design-of-experiments.md)), as FrF2 does with `randomize`, `replications`, `repeat.only` and `blocks` ([ADR 0010](docs/adr/0010-runs-put-a-design-in-a-random-order-with-replicates-repeats-and-blocks.md)). The list is in nested order:

1. Each block, in the order you declare it. A block is one machine or one day, for example. Each block runs every configuration.
2. Inside each block, each replicate. A replicate is the whole design again.
3. Inside each replicate, the configurations, shuffled with `randomize`. Each replicate is shuffled on its own. When `randomize` is `false`, the configurations keep their standard order.
4. Each run, `repeats` times, back to back.

`randomize` is required, so the choice of order is visible. `replicates` and `repeats` are 1 by default. With no `blocks`, all runs are in one block named `'all'`. `standardOrder` lets you sort the responses back into the order of the design. Measuring the response stays your job.

## Name a configuration

```ts
configuration.id; // 'b3f1…' (64 hex characters)
```

The id is the SHA-256 of the configuration's values as canonical JSON (keys sorted in code-unit order, integer-like names included). Two spaces that hold the same configuration give it the same id, so a stored result stays attached to its configuration when the space grows ([ADR 0005](docs/adr/0005-a-configuration-is-named-by-the-hash-of-its-values.md)).

A configuration has no index: an index is a position in one design. To run a stored configuration again, give its values to the space:

```ts
space.configuration({ reranker: 'minilm-l6', depth: 100, rrfK: 60 }); // the same id as design.at(4)
```

## Read the space

```ts
for (const [name, factor] of Object.entries(space.factors)) {
  if ('type' in factor)
    console.log(name, factor.type, factor.low, factor.high, factor.source);
  else for (const level of factor) console.log(name, level.value, level.source);
}
```

`space.factors` is the declaration, read-only: each factor is a list of levels, with each level's own `factors`, or a range. A host draws its own table from it. `space.bans` is the list of forbidden combinations, read-only, each with its source; it is empty when the space has no ban.

## Signatures

```ts
type Scalar = string | number | boolean;

type Level = {
  readonly value: Scalar;
  readonly source: string;
  readonly factors?: Factors;
};
type RangeBounds = {
  readonly low: number;
  readonly high: number;
  readonly source: string;
};
type Range = RangeBounds &
  (
    | {
        // int: every integer; float: continuous
        readonly type: 'int' | 'float';
        readonly step?: never;
        readonly log?: never;
      }
    | {
        readonly type: 'int' | 'float';
        readonly step: number;
        readonly log?: never;
      }
    | {
        readonly type: 'int' | 'float';
        readonly log: true;
        readonly step?: never;
      }
  );
type Factor = readonly [Level, ...Level[]] | Range;
type Factors = {
  readonly [name: string]: Factor;
};

type Bound = {
  readonly gt?: number;
  readonly gte?: number;
  readonly lt?: number;
  readonly lte?: number;
};
type Clause = readonly [Scalar, ...Scalar[]] | Bound;
type Ban<F extends Factors> = {
  // Each factor name in the tree of F, conditional ones included, with the clause of its
  // declaration: a list of its levels' values; a list of numbers or a Bound for a range with a
  // step or an int range; a Bound for a continuous range.
  readonly when: {
    readonly [N in DeclaredFactor<F>['name']]?: ClauseFor<
      Extract<DeclaredFactor<F>, { readonly name: N }>['factor']
    >;
  };
  readonly source: string;
};

type Size =
  | { readonly kind: 'exact'; readonly count: bigint }
  | { readonly kind: 'atMost'; readonly count: bigint }
  | { readonly kind: 'infinite' };

class SearchSpace<const F extends Factors> {
  constructor(factors: F, options?: { readonly bans: readonly Ban<F>[] });
  readonly factors: F;
  readonly bans: readonly Ban<F>[];
  readonly size: Size;
  contains(values: unknown): values is Values<F>;
  configuration(values: Values<F>): Configuration<F>;
}

// A type only: a configuration comes from a design or from space.configuration(values),
// which checks it, so no caller can build one that the space does not contain.
type Configuration<F extends Factors> = {
  readonly id: string;
  readonly values: Values<F>;
};

function grid<const F extends Factors>(space: SearchSpace<F>): Grid<F>;

interface Grid<F extends Factors> extends Iterable<Configuration<F>> {
  readonly length: number; // at most Number.MAX_SAFE_INTEGER
  readonly size: Exclude<Size, { kind: 'infinite' }>;
  at(index: number): Configuration<F>;
}

function sample<const F extends Factors>(
  space: SearchSpace<F>,
  n: number,
  random: Random,
): Configuration<F>[];

interface Random {
  integers(low: number, high: number, size: number): number[];
  random(size: number): number[];
  permutation(n: number): number[];
}

function coveringArray<const F extends Factors>(
  space: SearchSpace<F>,
  options: CoveringArrayOptions,
): Configuration<F>[];

type CoveringArrayOptions = {
  readonly strength: number; // a whole number from 1 to the number of factors
};

function fractional<const F extends Factors>(
  space: SearchSpace<F>,
  options: FractionalOptions,
): Configuration<F>[];

type FractionalOptions = {
  readonly reduction: number; // a whole number of at least 2
};

function responseSurface<const F extends Factors>(
  space: SearchSpace<F>,
  options: ResponseSurfaceOptions,
): Configuration<F>[];

type ResponseSurfaceOptions = {
  readonly design: 'face-centered' | 'box-behnken';
};

function screening<const F extends Factors>(
  space: SearchSpace<F>,
  options: ScreeningOptions,
): Configuration<F>[];

type ScreeningOptions = {
  readonly random: Random;
  readonly runs?: number; // a flat space only: a multiple of the level counts' LCM, at least 1 + Σ(levels − 1)
};

function neighbourhood<const F extends Factors>(
  space: SearchSpace<F>,
  configuration: Configuration<F>,
): Configuration<F>[];

// @zukhruf/search-space/analysis
function mainEffects<F extends Factors>(
  space: SearchSpace<F>,
  responses: readonly Response<F>[],
  options?: MainEffectsOptions,
): MainEffects[];

type Response<F extends Factors> = {
  readonly configuration: Configuration<F>;
  readonly value: number;
};

type MainEffectsOptions = {
  readonly level?: number; // of each confidence interval, 0.95 by default
};

type Estimate = {
  readonly estimate: number;
  readonly standardError: number;
  readonly interval: { readonly low: number; readonly high: number };
};

type MainEffects = {
  readonly branch: Readonly<Record<string, Scalar>>;
  readonly mean: Estimate;
  readonly factors: readonly {
    readonly name: string;
    readonly levels: readonly {
      readonly value: Scalar;
      readonly effect: Estimate;
    }[];
  }[];
  readonly residualDf: number;
};

function runs<F extends Factors>(
  configurations: readonly Configuration<F>[],
  options: RunsOptions,
): Run<F>[];

type RunsOptions = {
  randomize: Random | false;
  replicates?: number; // 1 by default
  repeats?: number; // 1 by default
  blocks?: readonly [string, ...string[]]; // ['all'] by default
};

type Run<F extends Factors> = {
  configuration: Configuration<F>;
  order: number;
  standardOrder: number;
  replicate: number;
  repeat: number;
  block: string;
};

class SearchSpaceError extends Error {}
```

`Values<F>` and `Ban<F>` are computed from the declaration `F`. Both entries also export the types that compute them, because TypeScript can write their names in the declarations that it emits for your code. In your own code, write `Values<F>` and `Ban<F>`.

| Type                   | What it is                                                                  |
| ---------------------- | --------------------------------------------------------------------------- |
| `FactorValues<N, D>`   | The values that the factor `N` with the domain `D` gives to a configuration |
| `LevelValues<N, L>`    | The same, for a domain that is a list of the levels `L`                     |
| `PlainLevel<L>`        | The levels of `L` that own no factors                                       |
| `ParentLevel<L>`       | The levels of `L` that own factors                                          |
| `BoxedIntersection<F>` | The values of all the factors of `F` together, in a tuple of one item       |
| `DeclaredFactor<F>`    | The name and the domain of each factor in the tree of `F`                   |
| `ClauseFor<D>`         | The clause that a ban can use for a factor with the domain `D`              |
| `ContinuousRange`      | A `Range` of the type `'float'` with no step                                |

`@zukhruf/search-space/analysis` exports, as types only, each type of the main entry that its signatures use, `SearchSpace` and `Configuration` included. So a file that imports only that entry can name them. Import the class `SearchSpace` from `@zukhruf/search-space`.

## What each call does underneath

| Call                                  | Underneath                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new SearchSpace(factors)`            | Checks the declaration (errors below) and computes the size of each factor and level once.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `space.size`                          | `infinite` when a float range has no step. Else the product over the factors of the sum over each factor's levels of the size of the level's own factors (1 when it has none); a range counts its values. All in `bigint`, so the count is exact at any size. `exact` with no ban, `atMost` with one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `space.contains(values)`              | Walks the factors from the top: a level factor needs one of its levels, then the factors of that level; a range needs a number, whole for `int`. A stepped value must sit within `1e-8` of a step; it is snapped to that step first and then checked against `[low, high]`, so `0.1 + 0.2` on a range that ends at `0.3` is contained. An unstepped value must be in `[low, high]`. The values hold no other name, and no ban matches them; a bound clause compares the snapped value.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `space.configuration(values)`         | `contains(values)`, then a `Configuration` of a copy of the values, with each value of a stepped range set to its step's exact value (`low + k × step`, rounded to the decimals of `low`, `high` and `step`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `grid(space)`                         | Throws when the space's count is above `Number.MAX_SAFE_INTEGER`. Else computes the digit range of each factor and level from `space.factors`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `grid.at(i)`                          | Mixed-radix decoding of `i`, last factor fastest; inside a factor, the level whose range holds the digit, then its own factors with the rest; a range gives the value of step `digit` without listing its values. Then `space.contains` on the values: an index whose values the space does not contain is a hole.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `for (… of grid)`                     | The indices 0 to `length − 1`, one at a time, without the holes; nothing is stored.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `sample(space, n, random)`            | For each factor, `random.integers(0, levels, 1)` chooses a level, then the same for the factors of that level; a range takes `random.integers(0, steps, 1)` for a step, or `random.random(1)` in `[low, high]` when it is continuous. A range with `log` takes `random.random(1)` in `[log(low), log(high)]`; an `int` range widens that to `[log(low − 0.5), log(high + 0.5)]` and rounds, as Optuna's `IntDistribution(log=True)` does. `space.configuration` sets a stepped value to its step. Drops a draw that `contains` rejects or whose id the sample holds. After 1,000 such draws in a row, a finite space of at most 200,000 grid indices puts the configurations of the grid that the sample does not hold in the order of `random.permutation` and takes the first ones, and a larger one throws; an infinite space draws only the levels whose factors hold a continuous range, and throws after 1,000 more such draws in a row.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `coveringArray(space, { strength })`  | One column for each factor. A conditional factor's column gets an extra "not present" level and constraints that tie it to the levels that own it; same-named factors under one factor share a column, one branch per owning level. The bans become covertable constraints. covertable's `make` builds the rows (AETG); each row, without its "not present" columns, goes through `space.configuration`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `fractional(space, { reduction })`    | Splits the space into branches, one for each choice of level of the factors that own factors, in grid order. In each branch, the other factors are the columns of a flat full factorial; the port of pyDOE3's `gsd(levels, reduction)` gives the first subset of its rows. A branch that is smaller than `reduction`, has fewer than two columns or that `gsd` refuses (`ReductionTooLargeError`) is taken whole. Each row whose values `contains` accepts goes through `space.configuration`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `responseSurface(space, { design })`  | Splits the space into combinations of the levels of the factors that are not ranges, in grid order. For each combination, builds the coded points of the design over its k ranges (`'face-centered'`: the 2^k corners, last range fastest, the 2k face centres and the centre; `'box-behnken'`: the ±1 pairs and the centre). Each coded value becomes `low`, `high` or the middle (arithmetic, or geometric with `log`; a stepped middle is `Math.round((steps − 1) / 2)`). Each point that `contains` accepts goes through `space.configuration`, which snaps it to a step; one configuration is kept per id.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `screening(space, { random, runs })`  | Splits the space into branches, as `fractional` does. In each branch, the free factors are the columns, a range with two levels, `low` and `high`, in decreasing level count. The run size N is the smallest multiple of the LCM of every pair's product of level counts that is at least 1 + Σ(L − 1), or, when that is above twice it, of the LCM of the level counts. Column 1 is 0…0 1…1 …, column 2 is 0 1 … repeated; each next column is the best of 100 random balanced columns (the levels 0 1 … repeated, in the order of `random.permutation(N)`), each improved by the swap of two levels that most lowers (rows matching a ban, Xu's J2) until J2 reaches its lower bound or no swap lowers it. First, the free factors that share a ban are joined (union-find); the rank of each group's sum-coded columns comes from rows of its own grid that no ban matches, walked depth first and fed to an exact elimination on `bigint` until full rank: the first and last row in grid order with each level of each column, then, only when those fall short, every row in grid order. A model rank 1 + Σ(rank − 1) below 1 + Σ(L − 1) throws, and so does a group whose walks place 65,536 levels before they settle it. A column is accepted only with no banned row and a full-rank sum-coded model matrix. When no column is accepted, the design is N rows the bans allow that maximise det(XᵀX): Fedorov's exchange from 5 nullify starts (p independent rows, then N − p drawn), over every allowed row when there are at most 4,096, else over a base row, the base row changed in one group at a time, and up to 4,096 drawn ones; a group of more than 4,096 allowed rows draws each row one column at a time, among the levels that complete no ban. At an N whose every pair's product of level counts divides it, the whole design is searched again until J2 reaches its lower bound (an orthogonal array), for at most 100 designs and 50 million row pairs compared, and the design of lowest J2 is kept. |
| `neighbourhood(space, configuration)` | `space.configuration(configuration.values)` checks the configuration. For each factor under its chosen levels, in grid order: its other levels in declared order, or, for a range, the steps at the value's step index − 1 and + 1 that are within the range. Each change sets the factors that the new level owns to their first level or `low`, and drops those of the old level. Each neighbour that `contains` accepts goes through `space.configuration`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `mainEffects(space, responses)`       | Groups the responses by branch, as `fractional` splits the space. In each branch, codes each free factor by the values its responses hold, sum coded (the last value is the reference), and fits least squares by QR (`LeastSquares` of `@zukhruf/statistics`, on ml-matrix). The reference level's effect is −Σ of the others, with SE √(1ᵀC1) from the covariance C; each interval is the estimate ± t at `level` and the residual degrees of freedom.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `runs(design, options)`               | Copies the indices 0 to `n − 1` for each block and replicate, puts them in the order of `randomize.permutation` unless `randomize` is `false`, then pushes each run `repeats` times. One pass; the list holds blocks × replicates × configurations × repeats runs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `configuration.id`                    | `sha256` (node:crypto) of the values as JSON, written pair by pair from the entries sorted by key in code-unit order. `JSON.stringify` of an object would put integer-like keys first, whatever the sort.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

## Errors

| Error              | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | What to do                                                                                 |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `SearchSpaceError` | The declaration is not an object, or names no factor; a factor is neither a list of levels nor a range; a factor has no level; a level is not an object; a level has a key other than `value`, `source` and `factors`; a level's `factors` is not an object naming at least one factor; two levels of one factor have the same value (a value's type counts: `1` and `"1"` differ); a source is blank; two factors that can appear in one configuration share a name (the factors of two levels of one factor may share one: they never appear together); a value is not a finite number, a string or a boolean; the options are not an object, or `bans` is not a list; the factors or the bans hold a value that `structuredClone` cannot copy, such as a function. The message names the factor and the level.                                                                                                                                                                                                                                                                                                                                                                                                             | Fix the declaration.                                                                       |
| `SearchSpaceError` | A range: a key other than `type`, `low`, `high`, `step`, `log` and `source`; `type` is not `int` or `float`; `low` or `high` is not a finite number, or `low ≥ high`; a span `high − low` that is not a finite number; `log` that is not `true`, or with `low ≤ 0`; `step ≤ 0`; `step` and `log` together; an `int` range with a bound or step that is not whole; `high − low` that is not a whole number of steps (the bound is never moved), or more steps than a number can count; more than 100 decimals; a blank source. A ban: not an object; a `when` that is not an object; no factor in `when`; a factor that is not in the space; a clause that is neither a list nor bounds; an empty list; a list value that the factor cannot take; a list for a continuous range; bounds for a factor that is not a range; bounds `{}`, or a bound that is not `gt`, `gte`, `lt` or `lte` with a finite number; bounds that no value of the range satisfies; factors that never appear in one configuration; a blank source. The message names the factor, and the ban's source; a ban with no source is named by the factors of its `when`, and a ban whose `when` is not an object by its position (`The ban at position 2`). | Fix the declaration.                                                                       |
| `SearchSpaceError` | `grid(space)`, `coveringArray(space, …)` or `fractional(space, …)` on a space with a float range that has no step. The message names the factor.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Give the range a `step`, or use `sample`.                                                  |
| `SearchSpaceError` | `grid(space)` on a space of more than `Number.MAX_SAFE_INTEGER` (2^53 − 1) configurations, more than a `number` index addresses exactly. The message gives the count and the limit.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Use `sample`, `coveringArray`, `fractional` or `responseSurface`, or declare fewer values. |
| `SearchSpaceError` | `sample(space, n, random)` on a finite space when 1,000 draws in a row add no configuration and the grid has more than 200,000 indices, too many to list. The message gives the count of configurations found and the source of each ban.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Ask for fewer configurations, or remove a ban that rejects most draws.                     |
| `SearchSpaceError` | `sample(space, n, random)` on an infinite space when 1,000 draws in a row from the continuous ranges add no configuration: the bans reject them. The message gives the count of configurations found and the source of each ban.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Check the bans, or give the continuous range a step.                                       |
| `SearchSpaceError` | `responseSurface(space, …)` on a combination of levels that has no range factor, or with `design: 'box-behnken'` on a combination with fewer than 3 range factors. The message names the combination and its range factors.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Declare the numeric factors as ranges, or use `'face-centered'`.                           |
| `SearchSpaceError` | `screening(space, …)` when bans leave a main effect inestimable on every row they allow, or tie together more factors than a walk of 65,536 levels of their grid can check. Bans that allow no row for the factors they name leave that branch out. The message names the bans' sources, the factors and how many of the parameters can be estimated.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Change the bans, or drop or merge the factors.                                             |
| `SearchSpaceError` | `neighbourhood(space, configuration)` when a factor under the configuration's chosen levels is a continuous range, which has no next step. The message names the factor.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Give the range a `step`.                                                                   |
| `SearchSpaceError` | `mainEffects(space, responses)` when the runs of a branch cannot separate the effects of some factors, or hold one value of a factor that declares two or more. The message names the branch and the factors.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Run a design that varies the factors independently, such as `screening`.                   |
| `SearchSpaceError` | `space.configuration(values)`, or `neighbourhood(space, configuration)`, with values that the space does not contain. The message gives the values, and the source of a ban that matches them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Use values of a configuration of this space.                                               |
| `RangeError`       | `grid.at(i)` with `i` outside `0 … length − 1` or not an integer, or on a hole (the message gives the ban's source); `sample(space, n)` with `n` not a positive integer; `coveringArray` with a `strength` that is not a whole number from 1 to the number of factors; `fractional` with a `reduction` that is not a whole number of at least 2; `screening` with `runs` on a space with branches, or with `runs` that is not a multiple of the LCM of the level counts or is below 1 + Σ(levels − 1); `runs` with `replicates` or `repeats` not a whole number of at least 1, or with a block name used twice; `mainEffects` with a response value that is not a finite number, or on runs of a branch fewer than its parameters or that leave no residual degrees of freedom (replicate the design).                                                                                                                                                                                                                                                                                                                                                                                                                        | A programming error in the caller.                                                         |

## The same concepts in other systems

| Here                                  | Google Vizier                            | scikit-learn                         | Optuna                                                                 | Ray Tune                                 | Design of experiments                                                                                                                                                                          |
| ------------------------------------- | ---------------------------------------- | ------------------------------------ | ---------------------------------------------------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SearchSpace`                         | `SearchSpace`                            | `param_grid` (dict or list of dicts) | defined by running the objective (`trial.suggest_*`)                   | the `param_space` dict                   | the factors and their levels                                                                                                                                                                   |
| factor                                | `ParameterConfig`                        | a key of `param_grid`                | a parameter name                                                       | a key                                    | factor                                                                                                                                                                                         |
| level                                 | a feasible value                         | a list item                          | a choice                                                               | a value of `grid_search` / `choice`      | level                                                                                                                                                                                          |
| level's `factors`                     | child parameters of a parent value       | a separate dict in a list of grids   | an `if` in the objective                                               | nested dicts                             | nested factor                                                                                                                                                                                  |
| `Range`                               | `bounds` with `scale_type` LINEAR or LOG | a scipy `uniform` / `loguniform`     | `FloatDistribution` / `IntDistribution` (`low`, `high`, `log`, `step`) | `tune.uniform`, `loguniform`, `quniform` | a quantitative factor                                                                                                                                                                          |
| `Ban`                                 | — (a trial is infeasible after it runs)  | —                                    | — (`constraints_func` after the trial)                                 | —                                        | — (ConfigSpace `ForbiddenAndConjunction`)                                                                                                                                                      |
| `grid(space)`, `grid.at`              | `GridSearchDesigner`                     | `ParameterGrid`, `ParameterGrid[i]`  | `GridSampler`                                                          | `grid_search`                            | full factorial                                                                                                                                                                                 |
| `sample(space, n, random)`            | `RandomDesigner`                         | `ParameterSampler`                   | `RandomSampler`                                                        | `choice` with `num_samples`              | random design                                                                                                                                                                                  |
| `coveringArray(space, { strength })`  | —                                        | —                                    | —                                                                      | —                                        | covering array of strength t (PICT `/o:t`, NIST ACTS, covertable `make`)                                                                                                                       |
| `fractional(space, { reduction })`    | —                                        | —                                    | —                                                                      | —                                        | fractional factorial (pyDOE3 `gsd`; FrF2 and DoE.base for two-level and orthogonal-array fractions)                                                                                            |
| `responseSurface(space, { design })`  | —                                        | —                                    | —                                                                      | —                                        | response-surface design: face-centred central composite or Box-Behnken (rsm `ccd`, `bbd`; pyDOE3 `ccdesign`, `bbdesign`; JMP Response Surface Design)                                          |
| `screening(space, { random, runs })`  | —                                        | —                                    | —                                                                      | —                                        | main-effects screening design: an orthogonal array of strength 2, or a nearly orthogonal one (JMP Main Effects Screening; Plackett-Burman for two levels; DoE.base `oa.design` from a catalog) |
| `neighbourhood(space, configuration)` | —                                        | —                                    | —                                                                      | —                                        | one-factor-at-a-time design around a centre point (ConfigSpace `get_one_exchange_neighbourhood`; Dakota `centered_parameter_study` with one step)                                              |
| `Configuration`                       | `Trial.parameters`                       | one parameter dict                   | `trial.params`                                                         | a config                                 | treatment combination                                                                                                                                                                          |
| `source`                              | —                                        | —                                    | —                                                                      | —                                        | — (this package's own: Ezz's GIGO rule)                                                                                                                                                        |

## Why not a package from npm

Searched on 2026-12-07: "search space", "parameter grid", "hyperparameter", "cartesian product", and `@stdlib` "cartesian".

| Candidate                                              | Version, downloads a week | Why it does not do the job                                                                                                              |
| ------------------------------------------------------ | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `@wlearn/automl`                                       | 0.3.0, 15                 | Its spaces belong to its own model-training executor (X, y, folds, scoring); no stand-alone space, no sources, no typed configurations. |
| `@stdlib/array-base-n-cartesian-product`               | 0.2.3, 62                 | Builds the whole product as an array; no conditional factors and no index decoding, so no sample without listing.                       |
| `fast-cartesian`, `just-cartesian-product` and similar | —                         | The same: products of flat lists.                                                                                                       |
| `bayesian-optimizer`, `@wlearn/bo`                     | —                         | Optimizers over continuous ranges, not a space of cited levels.                                                                         |

## Who uses it

| Consumer                                                | Uses                                                                                                                                                                                         |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| agent-plugin `apps/personal/skills/memory-curator/eval` | The search space of `recall`'s settings: its table, size, a grid of a slice, a random sample, and `coveringArray(recallSpace, { strength: 1 })` for `--smoke` (agent-plugin #7435, faf6dd9). |
| tokenshare lab `apps/lab/src/faults.ts`                 | A fault grid of toxic × reply × lenders × credit × peer (288 configurations) and a seeded sample of 40, through a vendored copy (tokenshare backlog #8240).                                  |

## Documentation

**Concepts**

- [Design of experiments](./docs/design-of-experiments.md): the method behind the package.

**Recipes**

- [Tune settings with a parameter sweep](./docs/recipes/tune-settings-with-a-parameter-sweep.md)
- [Generate combinatorial tests for test.each](./docs/recipes/combinatorial-testing-with-test-each.md)
- [Inject faults across a grid](./docs/recipes/inject-faults-across-a-grid.md)

**Decisions**

- [ADR 0001](./docs/adr/0001-a-search-space-is-declared-as-data-so-its-size-grid-and-sample-need-no-trial.md): a search space is declared as data, so its size, grid and sample need no trial.
- [ADR 0002](./docs/adr/0002-a-conditional-factor-lives-on-the-level-that-enables-it.md): a conditional factor lives on the level that enables it.
- [ADR 0003](./docs/adr/0003-every-level-names-the-source-that-put-it-in-the-space.md): every level names the source that put it in the space.
- [ADR 0004](./docs/adr/0004-the-grid-is-ordered-by-declaration-and-decoded-by-index.md): the grid is ordered by declaration and decoded by index.
- [ADR 0005](./docs/adr/0005-a-configuration-is-named-by-the-hash-of-its-values.md): a configuration is named by the hash of its values.
- [ADR 0006](./docs/adr/0006-the-space-says-what-is-legal-and-a-design-chooses-what-to-run.md): the space says what is legal, and a design chooses what to run.
- [ADR 0007](./docs/adr/0007-a-numeric-factor-may-be-a-range.md): a numeric factor may be a range.
- [ADR 0008](./docs/adr/0008-a-ban-forbids-a-combination-of-values.md): a ban forbids a combination of values.
- [ADR 0009](./docs/adr/0009-a-covering-array-covers-every-t-way-combination-in-few-configurations.md): a covering array covers every t-way combination in few configurations.
- [ADR 0010](./docs/adr/0010-runs-put-a-design-in-a-random-order-with-replicates-repeats-and-blocks.md): runs put a design in a random order, with replicates, repeats and blocks.
- [ADR 0011](./docs/adr/0011-a-fractional-design-is-a-generalized-subset-of-each-branch.md): a fractional design is a generalized subset of each branch.
- [ADR 0012](./docs/adr/0012-a-response-surface-design-runs-the-corners-faces-and-centre-of-each-range.md): a response-surface design runs the corners, faces and centre of each range.
- [ADR 0013](./docs/adr/0013-a-screening-design-is-a-balanced-strength-2-array-built-by-search-per-branch.md): a screening design is a balanced strength-2 array, built by search in each branch.
- [ADR 0014](./docs/adr/0014-a-neighbourhood-design-changes-one-factor-of-a-chosen-configuration.md): a neighbourhood design changes one factor of a chosen configuration at a time.
- [ADR 0015](./docs/adr/0015-main-effects-are-estimated-in-the-package-analysis-module.md): main effects are estimated in the package's analysis module.

**Copied code**

- [Copied code](./docs/copied-code.md): the pyDOE3 rows of `gsd([3, 4, 6], 4)` in two tests, and `compareKeys`.
