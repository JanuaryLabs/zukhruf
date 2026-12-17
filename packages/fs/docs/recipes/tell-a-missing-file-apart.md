# Recipe: Tell a missing file apart

**Use case.** A test collection has the splits that its qrels files give. SciFact at its pinned commit has `qrels/test.tsv` and no `qrels/dev.tsv`. A host that asks for a split that is not there must say which file is missing, and must not take a folder that it may not read for a missing split.

**What you need.** The `hf` CLI of Python's huggingface_hub, `DirFileSystem` and `FileNotFoundError` of `@zukhruf/fs`, and `BeirLayout` of `@zukhruf/evals/ranking`.

## The steps

1. Download the files of SciFact at its commit, and take the folder that `hf download` prints.
2. Read each split in a `try`.
3. Catch `FileNotFoundError` only. Every other error reaches the caller.

## The program

```sh
scifact=$(hf download mteb/scifact --repo-type dataset \
  --revision d56462d0e63a25450459c4f213e49ffdb866f7f9 \
  --include 'queries.jsonl' --include 'corpus.jsonl' --include 'qrels/*' \
  --format quiet)
node splits.ts "$scifact"
```

The program reads the test split and the dev split of SciFact.

```ts title="splits.ts"
import { BeirLayout } from '@zukhruf/evals/ranking';
import { DirFileSystem, FileNotFoundError } from '@zukhruf/fs';

const scifact = new DirFileSystem(process.argv[2]);

for (const split of ['test', 'dev'] as const) {
  try {
    const collection = await new BeirLayout({ split }).read(scifact);
    console.log(`${split}: ${collection.queries.size} queries`);
  } catch (error) {
    if (!(error instanceof FileNotFoundError)) throw error;
    console.log(`${split}: ${error.root} has no ${error.path}`);
    console.log(`  cause: ${(error.cause as Error).message}`);
  }
}
```

Output (`node --conditions=@zukhruf/source splits.ts "$scifact"`, Node 26.14.0, hf 2.7.0, 2026-12-17; `~` is the home folder):

```
test: 300 queries
dev: ~/.cache/huggingface/hub/datasets--mteb--scifact/snapshots/d56462d0e63a25450459c4f213e49ffdb866f7f9 has no qrels/dev.tsv
  cause: ENOENT: no such file or directory, open '~/.cache/huggingface/hub/datasets--mteb--scifact/snapshots/d56462d0e63a25450459c4f213e49ffdb866f7f9/qrels/dev.tsv'
```

## Why it works

The layout opens the files of its split through `scifact.open`. The commit has no `qrels/dev.tsv`, so the folder has none, and `DirFileSystem` turns the `ENOENT` of the open into a `FileNotFoundError` that keeps it as its `cause`. The program catches the class: it does not ask first whether the file exists ([ADR 0013](../adr/0013-a-missing-file-is-a-filenotfounderror-that-open-rejects-with.md)).

## Things to know

- **A folder that the process may not read is not a missing file.** Its `EACCES` reaches the caller as it is, so the program stops on it.
- **A refused token or a down server fails `hf download`,** before the program reads ([ADR 0018](../adr/0018-a-hugging-face-repository-is-read-through-the-hf-cli-into-a-folder.md)).
- **A file that no `--include` names may be missing too.** The folder of the commit holds the files that the downloads on the machine brought, so name each file of the split.
- **A file of the split that does open is closed.** A layout opens its files together; when one open rejects, it closes the handles of the others before it rejects ([design](../design/file-systems/README.md), "What each call does underneath").
