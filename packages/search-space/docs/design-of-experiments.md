**Context.** Design of experiments (DoE) is the method behind this package. It is about 100 years old and comes from farming, not from computers.

## Where it comes from

In the 1920s, Ronald Fisher worked at a farm research station in England (Rothamsted). The station wanted to know which fertilizer, seed and soil treatment gave the most wheat. Each test took a full season, so a bad test plan wasted a year. Fisher wrote down rules for planning tests so that each one gives a trustworthy answer. His book _The Design of Experiments_ (1935) gave the method its name. Today factories, medicine, chemistry and software use the same rules.

## The words

| DoE word                  | Meaning                                                | In your SQLite search test                 |
| ------------------------- | ------------------------------------------------------ | ------------------------------------------ |
| **factor**                | A setting you change                                   | tokenizer, ranking method                  |
| **level**                 | A value of a factor                                    | `porter` / `unicode61`; `bm25` / `vectors` |
| **treatment combination** | One set of levels (the package says **configuration**) | `porter` + `bm25`                          |
| **response**              | The number you measure                                 | recall@10, query time                      |
| **run**                   | One test of one combination                            | one benchmark execution                    |

## The big idea: change several factors together

The obvious way to test is **one factor at a time** (OFAT): fix everything, change the tokenizer, measure, then change the ranking, measure. DoE says this is a mistake for finding which factors matter, because it misses **interactions**. It has one right use: checking the neighbourhood of a configuration you already chose, such as the winner (`neighbourhood`).

An **interaction** is when the best value of one factor depends on another factor. Example:

|               | bm25 | vectors |
| ------------- | ---- | ------- |
| **porter**    | 0.80 | 0.70    |
| **unicode61** | 0.65 | 0.70    |

- With bm25, Porter stemming helps a lot (0.80 compared with 0.65).
- With vectors, the tokenizer has no effect (0.70 for both), because the embedding model does its own reading of the text.

OFAT can miss this. If you test the tokenizer with vectors fixed, you'd conclude that Porter doesn't matter. Testing every combination, which DoE calls a **full factorial design** and the package calls the **grid**, shows the interaction.

## Fisher's three rules for a fair test

1. **Randomization:** run the combinations in random order. If you run all the bm25 tests first, the disk cache is cold for them and warm for the vector tests, and that alone can produce a "winner".
2. **Replication:** run each combination more than once. One timing is noise. Several timings show how much the number moves between runs, so you can tell a real difference from luck.
3. **Blocking:** keep the things you are _not_ testing the same for every combination: the same machine, the same dataset and the same query set. If you can't (two machines, for example), make each machine run every combination, so the machine difference affects all combinations equally.

## Kinds of design

| Design                   | What it runs                                                                                  | When to use it                     | In the package?                                                         |
| ------------------------ | --------------------------------------------------------------------------------------------- | ---------------------------------- | ----------------------------------------------------------------------- |
| **Full factorial**       | Every combination                                                                             | Few factors, cheap runs            | Yes: `grid(space)`, `at(i)`                                             |
| **Random design**        | A random subset                                                                               | Large spaces                       | Yes: `sample(space, n, rng)`                                            |
| **Covering array**       | Every combination of t levels, in few runs                                                    | Bugs that need t settings together | Yes: `coveringArray(space, { strength })`                               |
| **Fractional factorial** | A chosen subset that still shows the main effects                                             | Many factors, costly runs          | Yes: `fractional(space, { reduction })` (GSD for mixed levels)          |
| **Response surface**     | The corners, faces and centre of each range, to fit a curve and find its peak                 | Fine-tuning numeric settings       | Yes: `responseSurface(space, { design })` (face-centred or Box-Behnken) |
| **Screening**            | Few runs, each level equally often and each pair crossed evenly (a balanced strength-2 array) | Which factors matter at all        | Yes: `screening(space, { random, runs })`, read with `mainEffects`      |
| **Neighbourhood**        | Each one-factor change of a chosen configuration                                              | Around a winner                    | Yes: `neighbourhood(space, configuration)`                              |
| **Adaptive (Bayesian)**  | Picks the next run from the results so far                                                    | Very costly runs                   | No (Optuna, Vizier)                                                     |

## What the package does and what you do

- **The package:** declares the factors and levels, records why each level is there, and says which combinations are legal and how many there are. Its designs give you the grid, a random sample, a covering array, a fractional factorial design, a response-surface design, a screening design or the neighbourhood of a configuration, each configuration with a stable id. `runs(configurations, options)` applies Fisher's three rules to a design: it puts the runs in a random order, adds replicates and back-to-back repeats, and makes each block (one machine or one day) run every configuration.
- **Your test harness:** carries out the runs in their order, keeps the conditions inside each block fixed, and measures the response. `mainEffects` from `@zukhruf/search-space/analysis` then estimates how much each level moves the response; any other comparison is the harness's.

In short, the package is the plan of the experiment and the fair order of its runs. Your harness carries the runs out and measures them.
