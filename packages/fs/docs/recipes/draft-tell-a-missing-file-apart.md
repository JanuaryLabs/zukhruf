# Draft recipe: Tell a missing file apart

> **Draft for zukhruf #7891, waiting for Ezz's go; no code yet.** The program shows the API on paper ([design](../design/file-systems/README.md)), so it cannot run before the code exists. Its output comes from a run of today's building blocks on the same commit (session e4889382, 2026-12-11): `TestCollection.read` of `@zukhruf/evals/ranking` for the test split, and `downloadFileToCacheDir` of `@huggingface/hub` 2.18.1 for `qrels/dev.tsv`, which threw the message of the last line. The fields `path` and `root` are the design of [ADR 0013](../adr/0013-a-missing-file-is-a-filenotfounderror-that-open-rejects-with.md).

**Use case.** A test collection has the splits that its qrels files give. SciFact at its pinned commit has `qrels/test.tsv` and `qrels/train.tsv`, and no `qrels/dev.tsv`. A host that asks for a split that is not there must say which file is missing, and must not take a refused token or a down server for a missing split.

**What you need.** `HfFileSystem` of `@zukhruf/fs/hugging-face`, `FileNotFoundError` of `@zukhruf/fs`, and `TestCollection` of `@zukhruf/evals/ranking`.

## The steps

1. Read each split in a `try`.
2. Catch `FileNotFoundError` only. Every other error reaches the caller.

## The program

The program reads the test split and the dev split of SciFact.

```ts title="splits.ts"
import { getHFHubCachePath } from '@huggingface/hub';

import { TestCollection } from '@zukhruf/evals/ranking';
import { FileNotFoundError } from '@zukhruf/fs';
import { HfFileSystem } from '@zukhruf/fs/hugging-face';

const scifact = new HfFileSystem({
  repo: { type: 'dataset', name: 'mteb/scifact' },
  revision: 'd56462d0e63a25450459c4f213e49ffdb866f7f9',
  cacheDir: getHFHubCachePath(),
});

for (const split of ['test', 'dev'] as const) {
  try {
    const collection = await TestCollection.read(scifact, {
      format: 'beir',
      split,
    });
    console.log(`${split}: ${collection.queries.size} queries`);
  } catch (error) {
    if (!(error instanceof FileNotFoundError)) throw error;
    console.log(`${split}: ${error.root} has no ${error.path}`);
    console.log(`  cause: ${(error.cause as Error).message}`);
  }
}
```

Output (from today's building blocks, see the note at the top):

```
test: 300 queries
dev: hf://datasets/mteb/scifact@d56462d0e63a25450459c4f213e49ffdb866f7f9 has no qrels/dev.tsv
  cause: cannot get path info for qrels/dev.tsv
```

## Why it works

`TestCollection.read` opens the files of the layout through `scifact.open`. For `qrels/dev.tsv`, `@huggingface/hub` 2.18.1 throws a plain `Error` with the message `cannot get path info for qrels/dev.tsv`, with no class and no code. `HfFileSystem` turns exactly that message into a `FileNotFoundError` and keeps the `Error` as its `cause`. A `DirFileSystem` does the same with `ENOENT` and `ENOTDIR`. The program catches the class: it does not ask first whether the file exists ([ADR 0013](../adr/0013-a-missing-file-is-a-filenotfounderror-that-open-rejects-with.md)).

## Things to know

- **A refused token is not a missing file.** The `HubApiError` of `@huggingface/hub` reaches the caller as it is, so the program stops on it.
- **A file of the split that does open is closed.** `TestCollection.read` opens the files of a layout together; when one open rejects, it closes the handles of the others before it rejects ([design](../design/file-systems/README.md), "What each call does underneath").
- **The match of the message is a gap of `@huggingface/hub`.** A new release that changes the message makes a missing file a plain `Error` again; the test of `HfFileSystem` opens a name that a repository does not have.
