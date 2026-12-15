# Recipe: Tune settings with a parameter sweep

**Use case.** A search over your own documents has settings: the tokenizer, and the weight of the title against the body. You do not know which values find the right document first. A parameter sweep tries each configuration on the same documents and the same queries, and measures one number for each: the response. Design of experiments calls this an optimization experiment (Montgomery, _Design and Analysis of Experiments_). When you change one setting at a time by hand, you miss the configurations where two settings work together, you lose track of which values gave which number, and no one can tell later why a value was tried.

**What you need.** `SearchSpace`, `grid` and `runs` from `@zukhruf/search-space`, `defaultRng` from `@zukhruf/random`, and `ReciprocalRank`, `RankingComparer` and `QrelsCase` from `@zukhruf/evals/ranking`. Install `@zukhruf/random` and `@zukhruf/evals` beside the package. A system to tune, here SQLite FTS5 from `node:sqlite`. A small set of documents and of queries whose relevant document you know.

## The steps

1. Declare the factors and their levels in a `SearchSpace`. Give each level its source: the page or the default that made it worth trying.
2. Give a factor that exists only under one level to that level, as its `factors`. Here `caseSensitive` is an option of the `trigram` tokenizer only, and `unicode61` and `trigram` each have their own `removeDiacritics`.
3. Declare a numeric setting as a range: `titleWeight` is an `int` range from 1 to 9 with a step of 4.
4. Ban a combination that cannot run, with its source: `trigram` refuses `case_sensitive 1` together with `remove_diacritics 1`.
5. Put the grid in run order with `runs([...grid(space)], { randomize: defaultRng(seed) })`. For each run, build the system from `run.configuration.values`, run the queries, and score each ranked list with a measure of `@zukhruf/evals/ranking`.
6. Store each response under `configuration.id`, then choose the configuration with the best response.

## The program

The program declares two factors, `tokenizer` and `titleWeight`, the conditional factors `caseSensitive` and `removeDiacritics`, and one ban. For each run, it builds an FTS5 table over 12 documents, runs 7 queries, and prints the run order, the start of the configuration id, the rank of the relevant document in the top 3 for each query, the response and the values. The response is the mean reciprocal rank in the top 3: `new ReciprocalRank({ k: 3 })` gives 1 for rank 1, 1/2 for rank 2, 1/3 for rank 3, 0 when the document is not in the top 3, as trec_eval's `recip_rank` does, and the program takes the mean over the queries. The measure names itself `RR@3`, as ir_measures does.

```ts title="sweep.ts"
import { DatabaseSync } from 'node:sqlite';

import {
  QrelsCase,
  RankingComparer,
  ReciprocalRank,
} from '@zukhruf/evals/ranking';
import { defaultRng } from '@zukhruf/random';
import { SearchSpace, grid, runs } from '@zukhruf/search-space';

const fts5 = 'https://sqlite.org/fts5.html';

const space = new SearchSpace(
  {
    tokenizer: [
      {
        value: 'unicode61',
        source: `the default tokenizer, ${fts5}#unicode61_tokenizer (4.3.1)`,
        factors: {
          removeDiacritics: [
            {
              value: 0,
              source: `keep diacritics, ${fts5}#unicode61_tokenizer`,
            },
            {
              value: 2,
              source: `remove diacritics, also from composed characters, ${fts5}#unicode61_tokenizer`,
            },
          ],
        },
      },
      {
        value: 'porter',
        source: `Porter stemmer around unicode61, ${fts5}#porter_tokenizer (4.3.3)`,
      },
      {
        value: 'trigram',
        source: `substring match, ${fts5}#the_trigram_tokenizer (4.3.4)`,
        factors: {
          caseSensitive: [
            { value: 0, source: `the default, ${fts5}#the_trigram_tokenizer` },
            { value: 1, source: `match case, ${fts5}#the_trigram_tokenizer` },
          ],
          removeDiacritics: [
            { value: 0, source: `the default, ${fts5}#the_trigram_tokenizer` },
            {
              value: 1,
              source: `remove diacritics, ${fts5}#the_trigram_tokenizer`,
            },
          ],
        },
      },
    ],
    titleWeight: {
      type: 'int',
      low: 1,
      high: 9,
      step: 4,
      source: `the weight of the title in bm25(), the body's is 1, ${fts5}#the_bm25_function`,
    },
  },
  {
    bans: [
      {
        when: { caseSensitive: [1], removeDiacritics: [1] },
        source: `trigram removes diacritics only when it ignores case, ${fts5}#the_trigram_tokenizer`,
      },
    ],
  },
);

const documents = [
  [
    'Café opening hours',
    'The café on the ground floor opens at eight and serves coffee until noon.',
  ],
  [
    'Coffee machine cleaning',
    'Clean the coffee machine every week with descaling tablets.',
  ],
  [
    'Running the nightly backup',
    'The backup job runs at midnight and copies the database to cold storage.',
  ],
  [
    'Storage costs',
    'Cold storage for a backup costs less than warm storage. We keep each backup for thirty days, then the backup is deleted.',
  ],
  [
    'JavaScript style guide',
    'Use const by default and prefer arrow functions in modules.',
  ],
  [
    'Shell scripts in CI',
    'Each script in the CI folder runs under bash in strict mode.',
  ],
  [
    'Résumé review',
    'Send your résumé to the hiring team before the interview.',
  ],
  [
    'Interview schedule',
    'Interviews take place on Tuesdays; each interview lasts one hour.',
  ],
  [
    'Printer setup',
    'Connect the printer to the office network and install the driver.',
  ],
  [
    'Network outages',
    'When the network fails, restart the router and report the outage.',
  ],
  ['Password reset', 'Reset a forgotten password from the sign-in page.'],
  [
    'Signing documents',
    'Documents that need a signature go through the legal team.',
  ],
] as const;

// Each query and the row id of the one document that answers it.
const queries = [
  ['cafe hours', 1],
  ['cleaning machines', 2],
  ['backup', 3],
  ['data storage', 3],
  ['resume', 7],
  ['scheduling interviews', 8],
  ['restart routers', 10],
] as const;

// Each word as an FTS5 string, joined with OR, so a word that is not in a document does not hide it.
const match = (text: string) =>
  text
    .split(/\s+/)
    .map((word) => `"${word.replaceAll('"', '""')}"`)
    .join(' OR ');

// trec_eval's recip_rank in the top 3, named RR@3.
const measure = new ReciprocalRank({ k: 3 });
const comparer = new RankingComparer();

// The response does not change from run to run, so one replicate is enough.
const list = runs([...grid(space)], { randomize: defaultRng(31957) });
console.log(space.size, `${list.length} runs`);
// The response of each configuration, stored under its configuration id.
const responses = new Map<string, { values: string; rr: number }>();
for (const { configuration, order } of list) {
  const { values } = configuration;
  const tokenize =
    values.tokenizer === 'unicode61'
      ? `unicode61 remove_diacritics ${values.removeDiacritics}`
      : values.tokenizer === 'trigram'
        ? `trigram case_sensitive ${values.caseSensitive} remove_diacritics ${values.removeDiacritics}`
        : values.tokenizer;
  using db = new DatabaseSync(':memory:');
  db.exec(
    `CREATE VIRTUAL TABLE docs USING fts5(title, body, tokenize = '${tokenize}')`,
  );
  const insert = db.prepare(
    'INSERT INTO docs (rowid, title, body) VALUES (?, ?, ?)',
  );
  documents.forEach(([title, body], i) => insert.run(i + 1, title, body));
  const search = db.prepare(
    'SELECT rowid FROM docs WHERE docs MATCH ? ORDER BY bm25(docs, ?, 1), rowid LIMIT 3',
  );
  // The reciprocal rank of each query: 1 / the rank of its relevant document, 0 when it is not in the top 3.
  const scores = queries.map(([text, relevant]) => {
    const ids = search
      .all(match(text), values.titleWeight)
      .map(({ rowid }) => String(rowid));
    const qrels = new QrelsCase({
      expected: new Map([[String(relevant), 1]]),
      weight: 1,
    });
    return measure.score(comparer.compare(ids, qrels)).value;
  });
  const rr = scores.reduce((sum, score) => sum + score, 0) / scores.length;
  responses.set(configuration.id, { values: JSON.stringify(values), rr });
  console.log(
    `${String(order).padStart(2)}  ${configuration.id.slice(0, 8)}  ranks ${scores.map((score) => (score ? 1 / score : '-')).join(' ')}  ${measure.name} ${rr.toFixed(3)}  ${JSON.stringify(values)}`,
  );
}

// The configurations with the best mean.
const best = Math.max(...[...responses.values()].map(({ rr }) => rr));
for (const [id, { values, rr }] of responses)
  if (rr === best)
    console.log(
      `best: ${id.slice(0, 8)}  ${measure.name} ${rr.toFixed(3)}  ${values}`,
    );
```

Output with Node 26.14 (SQLite 3.53.3):

```
{ kind: 'atMost', count: 21n } 18 runs
 0  723ea6fd  ranks 1 1 1 1 - - 1  RR@3 0.714  {"tokenizer":"trigram","caseSensitive":1,"removeDiacritics":0,"titleWeight":5}
 1  ede41989  ranks 1 1 1 1 1 1 1  RR@3 1.000  {"tokenizer":"trigram","caseSensitive":0,"removeDiacritics":1,"titleWeight":5}
 2  7346024e  ranks 1 1 2 2 - 1 1  RR@3 0.714  {"tokenizer":"unicode61","removeDiacritics":0,"titleWeight":1}
 3  6a9031ea  ranks 1 1 1 1 1 1 1  RR@3 1.000  {"tokenizer":"trigram","caseSensitive":0,"removeDiacritics":1,"titleWeight":9}
 4  e966026e  ranks 1 1 1 1 - 1 1  RR@3 0.857  {"tokenizer":"trigram","caseSensitive":0,"removeDiacritics":0,"titleWeight":5}
 5  354b866f  ranks 1 1 1 2 1 1 1  RR@3 0.929  {"tokenizer":"porter","titleWeight":9}
 6  53e0e684  ranks 1 1 1 2 1 1 1  RR@3 0.929  {"tokenizer":"unicode61","removeDiacritics":2,"titleWeight":9}
 7  8dad4208  ranks 1 1 1 2 1 1 1  RR@3 0.929  {"tokenizer":"porter","titleWeight":5}
 8  5396da30  ranks 1 1 2 1 - - 1  RR@3 0.643  {"tokenizer":"trigram","caseSensitive":1,"removeDiacritics":0,"titleWeight":1}
 9  a94db2ba  ranks 1 1 1 1 - 1 1  RR@3 0.857  {"tokenizer":"trigram","caseSensitive":0,"removeDiacritics":0,"titleWeight":9}
10  3cf2c648  ranks 1 1 1 1 - - 1  RR@3 0.714  {"tokenizer":"trigram","caseSensitive":1,"removeDiacritics":0,"titleWeight":9}
11  2ca0bd0f  ranks 1 1 2 2 1 1 1  RR@3 0.857  {"tokenizer":"unicode61","removeDiacritics":2,"titleWeight":1}
12  da2c19f0  ranks 1 1 1 2 - 1 1  RR@3 0.786  {"tokenizer":"unicode61","removeDiacritics":0,"titleWeight":5}
13  1d509b62  ranks 1 1 2 2 1 1 1  RR@3 0.857  {"tokenizer":"porter","titleWeight":1}
14  983f917d  ranks 1 1 1 2 1 1 1  RR@3 0.929  {"tokenizer":"unicode61","removeDiacritics":2,"titleWeight":5}
15  3ccb580a  ranks 1 1 2 1 - 1 1  RR@3 0.786  {"tokenizer":"trigram","caseSensitive":0,"removeDiacritics":0,"titleWeight":1}
16  0e1b5967  ranks 1 1 1 2 - 1 1  RR@3 0.786  {"tokenizer":"unicode61","removeDiacritics":0,"titleWeight":9}
17  7c35f74a  ranks 1 1 2 1 1 1 1  RR@3 0.929  {"tokenizer":"trigram","caseSensitive":0,"removeDiacritics":1,"titleWeight":1}
best: ede41989  RR@3 1.000  {"tokenizer":"trigram","caseSensitive":0,"removeDiacritics":1,"titleWeight":5}
best: 6a9031ea  RR@3 1.000  {"tokenizer":"trigram","caseSensitive":0,"removeDiacritics":1,"titleWeight":9}
```

## What the output shows

- The space holds at most 21 configurations (`space.size` is `{ kind: 'atMost', count: 21n }`): `unicode61` gives 2 (one for each `removeDiacritics` level), `porter` gives 1, `trigram` gives 4 (two `caseSensitive` levels by two `removeDiacritics` levels), and `titleWeight` has 3 values (1, 5 and 9). The ban removes `trigram` with `caseSensitive` 1 and `removeDiacritics` 1 for each weight, so the grid gives 18 configurations, and `runs()` gives 18 runs.
- The runs are in a random order. The seed 31957 gives the same order each time the program runs.
- The query `resume` finds `Résumé review` only when the tokenizer removes the diacritics: `unicode61` with `removeDiacritics` 2, `porter`, which wraps `unicode61` with its default `remove_diacritics 1`, and `trigram` with `removeDiacritics` 1. With `removeDiacritics` 0, the rank is `-`.
- The query `data storage` puts `Running the nightly backup` first only with `trigram`. The trigram tokenizer matches `data` inside `database`; the other tokenizers match only the word `storage`, which `Storage costs` holds more often.
- `caseSensitive` 1 loses the query `scheduling interviews`: `Interview schedule` holds the word only as `Interviews`, with a capital letter.
- `titleWeight` 5 moves the query `backup` from rank 2 to rank 1 for each tokenizer: the word is in the title of `Running the nightly backup`, and three times in the body of `Storage costs`. `titleWeight` 9 changes no rank against 5.
- The Porter stemmer gives nothing over `unicode61` with `removeDiacritics` 2 on these queries. Each query with a stemmed word (`cleaning machines`, `scheduling interviews`, `restart routers`) also holds a word that matches as written, and the OR query finds the document with it.
- Two configurations tie for the best response, 1.000: `trigram` with `caseSensitive` 0 and `removeDiacritics` 1, at `titleWeight` 5 and 9. Each puts the relevant document first for each query. Seven queries cannot tell the two weights apart: add queries where the title and the body disagree before you choose a weight. The two have the same score on each query, so a paired test such as `AllPairsVerdicts` of `@zukhruf/evals` has no difference to test here, and the program picks by the mean.

## Things to know

- **The grid runs every configuration.** `for (… of grid(space))` decodes the indices 0 to `length − 1` and skips the banned ones. The length is the product of the factors' sizes ([README, List the grid](../../README.md#list-the-grid)). When each run is costly or the grid is too large, give a sample to `runs()`: `sample(space, n, defaultRng(seed))` ([README, Take a sample](../../README.md#take-a-sample)).
- **Store a response by its configuration id, not by its index.** An index is a position in one design only, and it changes when you add a level. A configuration has no index. The configuration id is the SHA-256 of the values, so a stored response stays attached to its configuration when the space grows ([README, Name a configuration](../../README.md#name-a-configuration), [ADR 0005](../adr/0005-a-configuration-is-named-by-the-hash-of-its-values.md)).
- **A conditional factor appears only under its level.** `values.caseSensitive` exists only when `values.tokenizer` is `'trigram'`, and TypeScript narrows the type after that check ([ADR 0002](../adr/0002-a-conditional-factor-lives-on-the-level-that-enables-it.md)). Two levels can each own a factor with the same name and different levels, as `removeDiacritics` here.
- **A ban matches only the configurations that hold each of its factors.** The ban names `removeDiacritics`, which `unicode61` also owns. A `unicode61` configuration has no `caseSensitive`, so the ban does not match it ([README, Ban a combination](../../README.md#ban-a-combination), [ADR 0008](../adr/0008-a-ban-forbids-a-combination-of-values.md)).
- **A response that changes from run to run needs replicates.** This response is the same on each run: the same documents, queries and SQLite. So one replicate is enough, and the random order changes no number. A time changes from run to run: give `runs()` `replicates`, and `blocks` for each machine or day, and keep the data and the machine the same inside each block ([ADR 0010](../adr/0010-runs-put-a-design-in-a-random-order-with-replicates-repeats-and-blocks.md), [Fisher's three rules for a fair test](../design-of-experiments.md#fishers-three-rules-for-a-fair-test)).
