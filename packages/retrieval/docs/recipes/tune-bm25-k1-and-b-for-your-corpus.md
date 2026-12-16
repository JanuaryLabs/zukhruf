# Recipe: Tune BM25's k1 and b for your corpus

**Use case.** `SqliteBM25Retriever` scores with Lucene's BM25, and its `k1` and `b` are 1.2 and 0.75 when absent, Lucene's defaults ([ADR 0034](../adr/0034-the-sqlite-keyword-retriever-scores-with-lucenes-bm25-through-a-native-fts5-function-and-takes-k1-and-b.md)). These defaults are a good start, but they do not know your passages. When your long passages are the ones that answer, a `b` of 0.75 lowers their score too much, and a short passage that names the same words once ranks above them. The retriever takes `k1?` and `b?`, so you choose them on your own labelled queries. When you choose them on the same queries that you report, the score you report is too high.

**What you need.** A `SqlitePassageStore` on a connection that you open with `allowExtension: true`, the FTS5 keyword index that elt writes, and a set of labelled queries: each query with the id of the passage that answers it.

## The steps

1. Open the connection of the store with `allowExtension: true`. `SqliteKeywordIndex` loads the native function `retrieval_bm25` into it.
2. Split your labelled queries into two halves before you look at a score.
3. Score each `k1` and `b` of a small grid on the first half, with a metric such as reciprocal rank or nDCG@10.
4. Keep the defaults unless a setting scores higher than them on the first half.
5. Score the defaults and the pick on the second half, which the choice did not see. Give the pick to the retriever only when it wins there.

## The program

The program writes 16 passages into an in-memory SQLite database: for each of 8 topics, a long guide that answers the query and a short release note that names the same words once. It chooses `k1` and `b` on 4 labelled queries by mean reciprocal rank (MRR), and scores the defaults and the pick on the 4 other queries.

```ts title="tune-bm25.ts"
import { DatabaseSync } from 'node:sqlite';

import {
  OrMatch,
  SqliteBM25Retriever,
  SqliteKeywordIndex,
  SqlitePassageStore,
} from '@zukhruf/retrieval/sqlite';

// The connection must allow extensions: SqliteKeywordIndex loads the native
// scoring function retrieval_bm25 into it.
const database = new DatabaseSync(':memory:', { allowExtension: true });
database.exec(`
  CREATE TABLE docs_passages (id TEXT PRIMARY KEY, source TEXT NOT NULL, seq INTEGER NOT NULL, start INTEGER NOT NULL, "end" INTEGER NOT NULL, text TEXT NOT NULL);
  CREATE TABLE docs_keywords (rowid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, source TEXT NOT NULL, seq INTEGER NOT NULL, text TEXT NOT NULL);
  CREATE VIRTUAL TABLE docs_passages_fts USING fts5(text, content = 'docs_keywords');
`);

// Each topic has a long guide, which answers the query and repeats its
// words many times, and a short release note, which names the same words once.
const passages: Record<string, string> = {
  'backup-guide':
    'The mailbox backup runs every night. Each backup copies every mailbox to the vault, one mailbox at a time. Check the backup log in the morning. When a backup fails, the next backup copies the whole mailbox again, so it takes longer. Keep each backup for 30 days, then the vault deletes it. To restore a mailbox, pick a backup by its date.',
  'backup-note': 'Release 4.2 shows the size of each mailbox backup.',
  'key-guide':
    'Rotate the signing key every 90 days. Create the new signing key first, then sign with the new key, then retire the old signing key. Keep the old key for 30 days, so that a token signed with the old key still verifies. Never delete a key that signed a live token. Store each key in the vault, never on a disk.',
  'key-note': 'Release 4.3 shows the signing key of each token.',
  'disk-guide':
    'When a disk is 90 percent full, add a disk to the volume. The volume grows to the new disk at once, with no restart. Then move the oldest logs off the full disk. A full disk stops every write, so watch the disk alarm on each node. Order spare disks before the quarter ends.',
  'disk-note': 'Release 4.4 warns when a disk volume is full.',
  'cache-guide':
    'Clear the cache after each deploy. The cache keeps the old pages of the last release, so a user sees stale pages until the cache clears. Clear the cache of each node, then warm the cache with the top pages, so that the first user does not wait. A cache that is never cleared grows until the node runs out of memory.',
  'cache-note': 'Release 4.5 can clear the cache of one page.',
  'certificate-guide':
    'Renew the TLS certificate 30 days before it expires. Request the new certificate from the authority, install the certificate on each load balancer, then check that each node serves the new certificate. An expired certificate stops every client, and the alarm fires only on the day the certificate expires.',
  'certificate-note': 'Release 4.6 shows when a certificate expires.',
  'log-guide':
    'Each node ships its log lines to the central log store. The log store keeps each log line for 14 days. Search the log store by node and by time. When a node stops shipping its log, restart the log agent of that node, then check that new log lines arrive.',
  'log-note': 'Release 4.7 adds the node to each log line.',
  'user-guide':
    'To add a user, open the admin console and enter the email of the user. The user gets an invitation that is valid for 7 days. Give the user a role: a reader reads, a writer writes, and an owner also adds and removes each other user. Remove a user who leaves the team at once.',
  'user-note': 'Release 4.8 shows the role of each user.',
  'alarm-guide':
    'Each alarm pages the engineer on call. Acknowledge the alarm within 5 minutes, or the alarm pages the next engineer. Write what you did in the alarm thread. When an alarm fires more than three times in a week, open a ticket to fix the cause of the alarm.',
  'alarm-note': 'Release 4.9 adds a sound to each alarm.',
};
const insertPassage = database.prepare(
  'INSERT INTO docs_passages VALUES (?, ?, 0, 0, ?, ?)',
);
for (const [id, text] of Object.entries(passages)) {
  insertPassage.run(id, id, [...text].length, text);
}
database.exec(`
  INSERT INTO docs_keywords SELECT rowid, id, source, seq, text FROM docs_passages;
  INSERT INTO docs_passages_fts (docs_passages_fts) VALUES ('rebuild');
`);

const store = new SqlitePassageStore({
  database,
  passages: 'docs_passages',
  metadata: () => ({}),
});
const index = new SqliteKeywordIndex({ store, table: 'docs_passages_fts' });

// Labelled queries: each query and the id of its relevant passage, in two
// halves. The grid is chosen on the first half and checked on the second.
const tune: [string, string][] = [
  ['mailbox backup', 'backup-guide'],
  ['signing key', 'key-guide'],
  ['full disk', 'disk-guide'],
  ['user role', 'user-guide'],
];
const heldOut: [string, string][] = [
  ['clear cache', 'cache-guide'],
  ['certificate expires', 'certificate-guide'],
  ['node log', 'log-guide'],
  ['alarm', 'alarm-guide'],
];

// Mean reciprocal rank: 1 when the relevant passage is first, 1/2 when it
// is second, and 0 when it is not in the top 10.
async function mrr(
  retriever: SqliteBM25Retriever,
  queries: [string, string][],
): Promise<number> {
  let sum = 0;
  for (const [query, relevant] of queries) {
    const { passages } = await retriever.retrieve(query, { topK: 10 });
    const rank = passages.findIndex(({ passage }) => passage.id === relevant);
    if (rank >= 0) sum += 1 / (rank + 1);
  }
  return sum / queries.length;
}

const searchWith = (k1: number, b: number) =>
  new SqliteBM25Retriever({ matching: new OrMatch(index), k1, b });

// Start from the defaults, and move only to a setting that scores higher.
let pick = { k1: 1.2, b: 0.75, mrr: await mrr(searchWith(1.2, 0.75), tune) };
for (const k1 of [0.5, 1.2, 2.0]) {
  for (const b of [0.3, 0.75, 1.0]) {
    const score = await mrr(searchWith(k1, b), tune);
    console.log(`tune: k1 ${k1}, b ${b}: MRR ${score.toFixed(3)}`);
    if (score > pick.mrr) pick = { k1, b, mrr: score };
  }
}

console.log(`pick: k1 ${pick.k1}, b ${pick.b}`);
const atDefaults = await mrr(searchWith(1.2, 0.75), heldOut);
const atPick = await mrr(searchWith(pick.k1, pick.b), heldOut);
console.log(`held out, defaults k1 1.2, b 0.75: MRR ${atDefaults.toFixed(3)}`);
console.log(
  `held out, pick k1 ${pick.k1}, b ${pick.b}: MRR ${atPick.toFixed(3)}`,
);
```

Output:

```
tune: k1 0.5, b 0.3: MRR 1.000
tune: k1 0.5, b 0.75: MRR 0.875
tune: k1 0.5, b 1: MRR 0.500
tune: k1 1.2, b 0.3: MRR 1.000
tune: k1 1.2, b 0.75: MRR 0.875
tune: k1 1.2, b 1: MRR 0.500
tune: k1 2, b 0.3: MRR 1.000
tune: k1 2, b 0.75: MRR 0.875
tune: k1 2, b 1: MRR 0.500
pick: k1 0.5, b 0.3
held out, defaults k1 1.2, b 0.75: MRR 0.875
held out, pick k1 0.5, b 0.3: MRR 1.000
```

## What the output shows

- **On this corpus, `b` decides the rank, and `k1` does not.** At each `k1`, `b` 0.3 gives MRR 1.000 on the first half, 0.75 gives 0.875, and 1 gives 0.500. A higher `b` lowers the score of the long guides more, so the short release notes rank above more of them. The three `k1` values tie, so the pick takes `k1` 0.5 only because it comes first in the grid. These queries do not choose `k1`.
- **The pick wins on the queries that the choice did not see.** On the second half, the defaults give MRR 0.875: one guide ranks second, below its release note. The pick gives 1.000. The pick was chosen on the first half only, so this is a fair comparison.
- **Four queries are not evidence.** Here the gain is one query that moves from rank 2 to rank 1. The corpus was written so that the length of a passage matters. On your corpus, the pick can lose to the defaults on the second half. Then keep the defaults.
- **The real measurements agree with this method.** ADR 0034 chose `k1` and `b` on one half of the queries and scored them on the other half, over 10 seeded splits, with a paired randomization test on nDCG@10 for each query ([ADR 0034, Confirmation](../adr/0034-the-sqlite-keyword-retriever-scores-with-lucenes-bm25-through-a-native-fts5-function-and-takes-k1-and-b.md#confirmation)). On agent-backlog's search set (96 queries), the tuned setting gains 0.039 nDCG@10 on the held-out half (0.4554 to 0.4904, p 0.027). On SciFact it gains nothing (0.6835 to 0.6836, p 0.55). Anserini's fixed 0.9/0.4 is significantly worse on three of the six sets. So no one fixed setting is best: measure on your own queries.
- **With a small set of queries, use a paired test.** Compare the two settings query by query, as a paired randomization test or a paired t-test does. Use the pick only when the difference on the held-out half is significant. agent-backlog measured its own `k1` and `b` on its own queries after the release and kept the defaults, because no setting improved the measures of its lookups (#8567).

## Things to know

- **The defaults are Lucene's: `k1` 1.2 and `b` 0.75.** Every engine that ADR 0034 compares defaults to them (Lucene `BM25Similarity`, Tantivy `src/query/bm25.rs`, [ADR 0034](../adr/0034-the-sqlite-keyword-retriever-scores-with-lucenes-bm25-through-a-native-fts5-function-and-takes-k1-and-b.md)).
- **`k1` is a finite number, 0 or more, and `b` is a number from 0 to 1.** Any other value is a `RangeError` when you make the retriever (`src/sqlite/sqlite-bm25-retriever.test.ts`). At `k1` 0, a passage scores the IDF of each phrase that it holds, whatever its count and length (`src/sqlite/sqlite-keyword-index.test.ts`).
- **The connection of the store must allow extensions.** `SqliteKeywordIndex` loads the native function `retrieval_bm25` into it. Open it with `new DatabaseSync(path, { allowExtension: true })`, or `open(path, { allowExtension: true })` of `@zukhruf/sqlite-open`. Without that option, `new SqliteKeywordIndex(…)` throws a `TypeError` that names `allowExtension: true` (`src/sqlite/sqlite-keyword-index.test.ts`). A process that runs under Node's permission model (`--permission`) cannot load an extension, so it cannot use `SqliteKeywordIndex` (ADR 0034, Consequences).
- **The IDF is Lucene's, and it is always positive.** It is `log(1 + (N - n + 0.5) / (n + 0.5))`. So a word in half of the passages or more still adds to the score. FTS5's own `bm25()` gave such a word a score of about 0 (#7499, `src/sqlite/sqlite-keyword-index.test.ts`).
- **The tokenizer stays `unicode61`.** `tokenchars '-_'` keeps `memory-curator` as one token, but it gains on no measured set and loses on SciFact (−0.0148 nDCG@10, p 0.015). elt's DDL lets a host choose another tokenizer (ADR 0034, Considered Options).
