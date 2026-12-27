# Recipe: Tell a missing file apart

**Use case.** A test collection has the splits that its qrels files give. SciFact at its pinned commit has `qrels/test.tsv` and no `qrels/dev.tsv`. A host that asks for a split that is not there must say which file is missing, and must not take a folder that it may not read for a missing split.

**What you need.** The `hf` CLI of Python's huggingface_hub, `DirFileSystem`, `FileNotFoundError` and `readFile` of `@zukhruf/fs`, and `BeirQrels` of `@zukhruf/evals/ranking`, which parses the text of a qrels file.

## The steps

1. Download the qrels files of SciFact at its commit, and take the folder that `hf download` prints.
2. Read the qrels file of each split in a `try`.
3. Catch `FileNotFoundError` only. Every other error reaches the caller.

## The program

```sh
scifact=$(hf download mteb/scifact --repo-type dataset \
  --revision d56462d0e63a25450459c4f213e49ffdb866f7f9 \
  --include 'qrels/*' \
  --format quiet)
node --conditions=@zukhruf/source splits.ts "$scifact"
```

The program reads the qrels of the test split and of the dev split of SciFact.

```ts title="splits.ts"
import { BeirQrels } from '@zukhruf/evals/ranking';
import { DirFileSystem, FileNotFoundError, readFile } from '@zukhruf/fs';

const scifact = new DirFileSystem(process.argv[2]);

for (const split of ['test', 'dev']) {
  try {
    const tsv = await readFile(scifact, `qrels/${split}.tsv`, 'utf8');
    const qrels = new BeirQrels().parse(tsv);
    console.log(`${split}: ${qrels.queries.size} judged queries`);
  } catch (error) {
    if (!(error instanceof FileNotFoundError)) throw error;
    console.log(`${split}: ${error.root} has no ${error.path}`);
    console.log(`  cause: ${(error.cause as Error).message}`);
  }
}
```

Output (`node --conditions=@zukhruf/source splits.ts "$scifact"`, Node 26.15.0, hf 2.7.0, 2026-12-27; `~` is the home folder):

```
test: 300 judged queries
dev: ~/.cache/huggingface/hub/datasets--mteb--scifact/snapshots/d56462d0e63a25450459c4f213e49ffdb866f7f9 has no qrels/dev.tsv
  cause: ENOENT: no such file or directory, open '~/.cache/huggingface/hub/datasets--mteb--scifact/snapshots/d56462d0e63a25450459c4f213e49ffdb866f7f9/qrels/dev.tsv'
```

## Why it works

`readFile` opens the qrels file of the split through `scifact.open`. The commit has no `qrels/dev.tsv`, so the folder has none, and `DirFileSystem` turns the `ENOENT` of the open into a `FileNotFoundError` that keeps it as its `cause`. The program catches the class: it does not ask first whether the file exists ([ADR 0013](../adr/0013-a-missing-file-is-a-filenotfounderror-that-open-rejects-with.md)).

## Things to know

- **A folder that the process may not read is not a missing file.** Its `EACCES` reaches the caller as it is, so the program stops on it.
- **A refused token or a down server fails `hf download`,** before the program reads ([ADR 0018](../adr/0018-a-hugging-face-repository-is-read-through-the-hf-cli-into-a-folder.md)).
- **A file that no `--include` names may be missing too.** The folder of the commit holds the files that the downloads on the machine brought, so name each file that the program reads.
- **The layouts of `@capricious/collections` read through a `FileSystem` in the same way.** `BeirLayout` reads the corpus, the queries and the qrels of a split, and its `read` rejects with the same `FileNotFoundError` for a file that is not there ([design](../design/file-systems/README.md), "What each call does underneath").
