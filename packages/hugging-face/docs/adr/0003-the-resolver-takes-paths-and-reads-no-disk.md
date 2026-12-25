# The resolver takes paths and reads no disk

Status: Accepted 2026-12-25 (backlog #10632).

Decision-makers: the zukhruf session of 2026-12-25, from the count of the callers and the rules of `datasets`. Ezz approved the API that has it ("Go, as on paper").

To say which files a split holds, the package needs the card and the names of the files. It never needs their bytes. The callers hold those names in different ways. evals, `@zukhruf/nx` and capricious have a `FileSystem` of `@zukhruf/fs`. elt has the list of files of a commit, which the `hf` download writes as `trees/<commit>.json`, and that list also has the files that a partial download lacks.

`datasets` lists a file system for each pattern (`resolve_pattern`, `data_files.py:303-406`).

## Decision

`card.resolve(paths)` takes the paths of the files, relative to the root of the dataset, and gives `DatasetFiles`. It is synchronous and reads no disk.

1. `DatasetFiles.from(fileSystem)` is the reader for a caller that holds a `FileSystem`. It reads `README.md` and `.huggingface.yaml`, lists every file once, and calls `resolve`. Its counterpart is `load_dataset_builder(folder)`.
2. A path that is not relative is a `TypeError`: the caller made it, not the card.
3. The answer has the problems as values. A config is `resolved` with its files or `refused` with its problems, so one bad config does not hide a good one.
4. `undeclared` never repeats a problem. It has the data files that no config claims. A config with patterns claims each file that one of them matches, also when another of its patterns is a problem. A config with no patterns claims every data file below its `data_dir` or the root, whatever its search gave.

## Considered Options

- **Only `from(fileSystem)`.** elt would write a `FileSystem` over a list of names to call it.
- **Only `resolve(paths)`.** Three callers would each write the walk and the reading of the two files. `@zukhruf/fs` has no walk of a whole tree.
- **`glob` of `@zukhruf/fs` for each pattern.** Node's matcher expands braces, which `datasets` reads as text ([ADR 0004](./0004-a-glob-is-matched-by-minimatch-with-braces-off-and-pattern-features-are-refused.md)). It also lists the folder again for each pattern.
- **Throw at the first problem.** A check wants all of them, and [evals ADR 0024](../../../evals/docs/adr/0024-a-dataset-folder-is-checked-against-its-card-by-the-subpath-that-owns-the-card.md) already gives a list. Only the card throws, because without it nothing else can be said.

## Consequences

- A pattern with no match can mean a wrong card or a download that lacks a file. The package cannot tell them apart. The caller knows where its paths came from.
- `HfDatasetLayout` lists the folder once, also for a card that names files only. It opened them with no listing before. That served a file system for which a listing was a request to the Hub, which [fs ADR 0018](../../../fs/docs/adr/0018-a-hugging-face-repository-is-read-through-the-hf-cli-into-a-folder.md) removed.
- mteb cannot use the resolver until its repository can list files. It reads `patterns` until then.

## Confirmation

This is not written yet, so no test of the package confirms it. Each recorded case of `datasets` will run in two ways that must give one answer: `from` over a folder, and `resolve` with the paths of that folder.

Recorded on 2026-12-25 from `datasets` 5.2.0, in [`datasets-5.2.0.json`](../../src/testing/datasets-5.2.0.json): a later config whose file is missing does not stop a good first config (`path-with-no-file-after-a-good-config`). As the first config, it stops every config of the card (`path-with-no-file-before-a-good-config`). Here it never does. The file of `undeclared-file` is left unread with no message.
