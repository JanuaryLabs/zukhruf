# Draft recipe: Read a test collection at a Hub commit

> **Draft for zukhruf #7891.** The file systems shipped in 75331964; this recipe reads through the layouts of #7920, and drops "draft" when its program runs with real output. The program shows the API ([design](../design/file-systems/README.md)). Its output comes from a run of today's building blocks on the same bytes (session e4889382, 2026-12-11): `downloadFileToCacheDir` of `@huggingface/hub` 2.18.1 and `TestCollection.read` of `@zukhruf/evals/ranking` on the folder of the cache. The import path `@zukhruf/fs/hugging-face` is the one that [ADR 0011](../adr/0011-read-only-file-systems-are-part-of-zukhruf-fs-and-the-hugging-face-one-is-a-subpath-with-an-optional-peer.md) decides.

**Use case.** SciFact is a BEIR test collection on the Hugging Face Hub, in the repository `mteb/scifact`. retrieval-eval scores its systems against it, and mteb's `beir-keyword` recipe reads it too. Today each of them downloads and caches the files with code of its own, in two layouts, and names the BEIR files again. When the repository changes on `main`, the qrels grade text that is no longer there, and the scores move with no change to the system.

**What you need.** `HfFileSystem` of `@zukhruf/fs/hugging-face`, `BeirLayout` of `@zukhruf/evals/ranking` ([ranking ADR 0013](../../../evals/docs/adr/ranking/0013-a-layout-reads-and-writes-a-test-collection-and-a-format-parses-and-stringifies-one-file.md)), `@huggingface/hub` for the folder of the cache, and the commit that MTEB pins for the task (`dataset.revision` in its task metadata).

## The steps

1. Make an `HfFileSystem` of the repository at its commit, with the cache folder of Python's huggingface_hub.
2. Read the collection with the `BeirLayout` of the split.
3. Record the snapshot of the file system beside the result.

## The program

The program reads the test split of SciFact and prints its size and its snapshot.

```ts title="read-scifact.ts"
import { getHFHubCachePath } from '@huggingface/hub';

import { BeirLayout } from '@zukhruf/evals/ranking';
import { HfFileSystem } from '@zukhruf/fs/hugging-face';

const scifact = new HfFileSystem({
  repo: { type: 'dataset', name: 'mteb/scifact' },
  revision: 'd56462d0e63a25450459c4f213e49ffdb866f7f9',
  cacheDir: getHFHubCachePath(),
});

const collection = await new BeirLayout({ split: 'test' }).read(scifact);
let pairs = 0;
for (const query of collection.qrels.queries)
  pairs += collection.qrels.case(query).expected.size;

console.log(
  `${collection.corpus.size} documents, ${collection.queries.size} queries, ${pairs} judged pairs`,
);
console.log(await scifact.snapshot());
```

Output (from today's building blocks, see the note at the top):

```
5183 documents, 300 queries, 339 judged pairs
hf://datasets/mteb/scifact@d56462d0e63a25450459c4f213e49ffdb866f7f9
```

## Why it works

The layout opens `corpus.jsonl`, `queries.jsonl` and `qrels/test.tsv` through `scifact.open`. The file names stay inside `@zukhruf/evals/ranking`, so the program names none of them. `scifact.open` calls `downloadFileToCacheDir` at the commit. The first run downloads the three files into `<cacheDir>/datasets--mteb--scifact/`. A later run finds them in the cache and sends no request (`download-file-to-cache-dir.ts:83-87` of `@huggingface/hub` 2.18.1), so it also runs offline. The snapshot is the root of the file system: git already names the bytes of a commit ([ADR 0015](../adr/0015-a-snapshot-names-the-bytes-of-a-whole-file-system.md)).

## Things to know

- **A branch or a tag is refused.** `revision: 'main'` throws a `RangeError` when the file system is made, before any request ([ADR 0014](../adr/0014-a-hugging-face-file-system-reads-only-at-a-commit-through-the-cache-folder-that-the-caller-gives.md)).
- **Python shares the cache.** `getHFHubCachePath()` reads `HF_HUB_CACHE` and `HF_HOME` as huggingface_hub does. The file system reads no environment, so the program gives the folder.
- **`@huggingface/hub` writes to the console on a download.** The run of 2026-12-11 printed `Downloading <path> to <cache>/blobs/<sha256>.incomplete`, and a warning that the requests had no `HF_TOKEN`. A cached commit prints neither.
- **A private or gated repository needs a token.** Give `accessToken`; the file system does not read `HF_TOKEN`.
