# A snapshot names the bytes of a whole file system

Superseded in part on 2026-12-17 (#9032) for `HfFileSystem`, which is removed. The folder of a commit in the cache of huggingface_hub, which `hf download --format quiet` prints, is read by a `DirFileSystem`, whose snapshot is the `h1:` hash of the files of that folder, and the folder holds no metadata of the download ([ADR 0018](./0018-a-hugging-face-repository-is-read-through-the-hf-cli-into-a-folder.md)).

Status: Accepted 2026-12-11 (backlog #7891).

Decision-makers: the zukhruf session e4889382, from the leaders below. Ezz, on 2026-12-11: asked what a snapshot names and how a host sees a change of layout, he chose "Whole tree + layout key" over "Files the load read" (the form of retrieval-eval 9e20480).

An evaluation records which bytes it read, so that it knows when a result is stale: the qrels belong to one snapshot of a corpus. The prototype in retrieval-eval names a folder by `sha256:` and the hex of a hash of the files that one load read, and a Hub repository by `<repository>@<revision>` and the JSON array of the sorted paths that the load read (`folder-source.ts:26`, `hugging-face-source.ts:54`, since 9e20480). The summary that it hashes is the one of Go's `dirhash.Hash1`: a line `<sha256 hex>  <name>\n` for each file, in the byte order of the names. Only the prefix and the encoding differ. A hash of "the files that one load read" needs the names of those files, and only the format knows them, so each host that hashes names the BEIR files again (#7851).

| Leader       | The name of a tree of files                                                                    | Source                                                       |
| ------------ | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Go           | `dirhash.HashDir`: `Hash1` over every file under a folder, `h1:` and base64; `go.sum` keeps it | `golang.org/x/mod/sumdb/dirhash/hash.go:31-64,70-112`        |
| Hugging Face | the commit of the repository; the cache keeps each commit in `snapshots/<commit>/`             | `hf_file_system.py:386`; the cache layout of huggingface_hub |
| ir_datasets  | an `expected_md5` for each download                                                            | `ir_datasets/util/download.py`                               |
| npm          | the `integrity` of each package in the lockfile                                                | https://docs.npmjs.com/cli/configuring-npm/package-lock-json |

## Decision

- `snapshot(): Promise<string>` names the bytes of the whole file system. The same bytes give the same snapshot.
- `DirFileSystem` gives Go's `HashDir` with an empty prefix: it lists every file under the root, sorts the names by their UTF-8 bytes as Go's `slices.Sort` does, streams each file through sha256, writes a line `<hex>  <name>\n` for each, and gives `h1:` and the standard base64 of the sha256 of these lines. A name with a newline rejects with a `TypeError` with the code `ERR_INVALID_ARG_VALUE`, as `Hash1` refuses one.
- `HfFileSystem` gives its `root`, `hf://datasets/<name>@<revision>`. Git already names the bytes of a commit, so it reads no file.
- The snapshot names the whole tree, so the host names no file.
- A host that reads a part of a file system keys what it makes by the snapshot and by the part that it declares, such as the layout of a test collection (`{ format: 'beir', split: 'test' }`). Another split of the same tree is then another key. Bazel and Nx key a target by its declared inputs in the same way, and Ezz ruled on 2026-12-03 that a key comes from declared dependencies, never from reads that a trace found (#7103).

## Considered Options

- **The names that a load opened, which the file system records.** retrieval-eval 9e20480 (2026-12-11, #7866 finding 7) found that `<repository>@<revision>` stayed the same when the layout changed, so its stages stayed up to date on stale outputs. It made the snapshot of `HuggingFaceSource` `<repository>@<revision>` and the JSON array of the sorted paths that the load read. That key is traced from the reads. The layout that the host declares carries the same change, and the file system keeps no state for each load.
- **A hash of the names that the caller gives**, as Go's `Hash1(files, open)` takes them. The host must then know the files of the format, which puts the BEIR names back into each host (#7851).
- **The encoding of the prototype, `sha256:` and hex.** It hashes the same summary, but no tool writes it. Go's `h1:` is what `go.sum` writes.
- **A hash of the bytes of a Hub repository.** The commit names them already, and the hash would read each file again.

## Consequences

- A file of a folder that no format reads, such as a README, changes the snapshot of the folder. The snapshot changes more often than the data that a load read, and never less often. The folders of the test collections of retrieval-eval hold only their three files (`git ls-files`, 2026-12-11).
- The snapshot of a folder reads every file again after a load. A write to the folder between the load and the snapshot goes unseen. A commit has no such gap, because the cache keeps its files by content.
- The snapshots in retrieval-eval's lock change from `sha256:<hex>` and `<repository>@<revision> [<paths>]` to `h1:<base64>` and `hf://…`, beside the layout. The host writes its lock again once; no old form is read. SciFact's two judgments files and two judge-check files record the snapshot, and the DeepSeek grades cannot be made again (#7737), so their snapshot field is written again once, as Ezz chose for 9e20480 on 2026-12-11: the same commit, the same files, the same grades.

## Confirmation

- golang/mod `sumdb/dirhash/hash.go:31-64` (`Hash1`) and `:70-112` (`HashDir`, `DirFiles`), read 2026-12-11.
- The test of `DirFileSystem.snapshot` gives the string that `dirhash.HashDir(dir, "", dirhash.Hash1)` of Go gives for the same folder, and the string that `sha256sum $(find . -type f | sort) | sha256sum` names in hex.
