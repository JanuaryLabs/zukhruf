# Draft recipe: Know when a result is stale

> **Draft for zukhruf #7891.** The file systems shipped in 75331964; this recipe reads through the layouts of #7920, and drops "draft" when its program runs with real output. The program shows the API ([design](../design/file-systems/README.md)). Its snapshots come from `dirhash.HashDir(dir, "", dirhash.Hash1)` of Go (golang.org/x/mod) on the same files, before and after the same change (session e4889382, 2026-12-11).

**Use case.** An evaluation keeps its results: runs, judgments, scores. It must run a stage again when the data under the stage changes, and only then. retrieval-eval found two ways to miss a change (#7866 finding 7): the bytes of a file change, or the host reads another part of the same data, such as another split. A key that misses either keeps a stale result as up to date.

**What you need.** `DirFileSystem` and `TemporaryFiles` of `@zukhruf/fs`, and `BeirLayout` of `@zukhruf/evals/ranking`, which names itself in `toJSON()` as `{ format, split }` ([ranking ADR 0013](../../../evals/docs/adr/ranking/0013-a-layout-reads-and-writes-a-test-collection-and-a-format-parses-and-stringifies-one-file.md)).

## The steps

1. Make a `DirFileSystem` of the folder of the collection.
2. Key each result by the snapshot of the file system and by the layout that the host declares.
3. Compare the key of the stored result with the key of now.

## The program

The program writes a small BEIR collection with a test split and a dev split, keys both splits, then adds a qrels line to the test split.

```ts title="stale.ts"
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';

import { BeirLayout } from '@zukhruf/evals/ranking';
import { DirFileSystem, TemporaryFiles } from '@zukhruf/fs';

await using folder = await new TemporaryFiles().directory('collection-', {
  files: {
    'corpus.jsonl':
      '{"_id":"d1","title":"Locks","text":"The kernel frees a file lock when its process stops."}\n' +
      '{"_id":"d2","title":"Queues","text":"A queue keeps its jobs in SQLite."}\n',
    'queries.jsonl':
      '{"_id":"q1","text":"who frees a file lock"}\n' +
      '{"_id":"q2","text":"where does a queue keep its jobs"}\n',
    'qrels/test.tsv': 'query-id\tcorpus-id\tscore\nq1\td1\t1\n',
    'qrels/dev.tsv': 'query-id\tcorpus-id\tscore\nq2\td2\t1\n',
  },
});
const collection = new DirFileSystem(folder.path);

// The key of a result: the bytes of the folder, and the part that the host declares.
const key = async (split: 'test' | 'dev') =>
  JSON.stringify({
    snapshot: await collection.snapshot(),
    layout: new BeirLayout({ split }),
  });

const test = await key('test');
console.log('test   ', test);
console.log('dev    ', await key('dev'));

await appendFile(join(folder.path, 'qrels/test.tsv'), 'q1\td2\t1\n');
const changed = await key('test');
console.log('changed', changed);
console.log(
  changed === test
    ? 'the test result is up to date'
    : 'the test result is stale',
);
```

Output (snapshots from Go's `dirhash`, see the note at the top):

```
test    {"snapshot":"h1:uH8hCHhwtO4T1ykrFQKoiLoHcXrraO4DUpYy99hzSB0=","layout":{"format":"beir","split":"test"}}
dev     {"snapshot":"h1:uH8hCHhwtO4T1ykrFQKoiLoHcXrraO4DUpYy99hzSB0=","layout":{"format":"beir","split":"dev"}}
changed {"snapshot":"h1:YQ+euer+0Qs51RULhKz5OYvesmSkc+sKjEnuLDU+mQw=","layout":{"format":"beir","split":"test"}}
the test result is stale
```

## What the output shows

- The test split and the dev split have one snapshot, because they are one folder. Their keys differ by the layout, which the host declares. A host that keyed by the snapshot alone would take a dev result for a test result.
- One added line gives a new snapshot, so the test result is stale.
- The snapshot names every file of the folder. A change to `qrels/dev.tsv` also makes the test result stale. The key changes more often than the bytes that a load read, and never less often ([ADR 0015](../adr/0015-a-snapshot-names-the-bytes-of-a-whole-file-system.md)).

## Things to know

- **The snapshot is the `h1:` of `go.sum`.** It is the base64 of the sha256 of the lines `<sha256 hex>  <name>\n`, one for each file in the byte order of the names. `sha256sum $(find . -type f | sed 's|^\./||' | LC_ALL=C sort) | sha256sum` in the folder prints the same hash in hex.
- **The key comes from what the host declares, not from what a load read.** Bazel and Nx key a target by its declared inputs in the same way.
- **The snapshot reads each file.** A write to the folder between a load and its snapshot goes unseen. Keep a collection folder for the collection's files.
