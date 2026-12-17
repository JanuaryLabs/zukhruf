# File systems in `@zukhruf/fs` — design for review

> **Design (backlog #7891), accepted and built.** The file systems of ADRs 0011 to 0015 shipped in 75331964. The layouts and formats of [ranking ADR 0013](../../../../evals/docs/adr/ranking/0013-a-layout-reads-and-writes-a-test-collection-and-a-format-parses-and-stringifies-one-file.md) of `@zukhruf/evals` are #7920; they shipped in 4453dd75, and the four recipes run.

An eval reads its data from files: the corpus, the queries and the qrels of a test collection, or the rows of a dataset. The files are in a folder on the disk, or in a Hugging Face Hub repository. Today four repositories read these files with code of their own. This page gives one way to read them: a **file system** opens a file by its name and names the bytes that it holds.

## Why

A survey of the repositories on 2026-12-11 (backlog #7891) found two pieces of knowledge that three or more places write by hand:

| Knowledge                                                    | Places                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Read a file of a Hub repository at a commit, through a cache | retrieval-eval `packages/collection/src/sources/hugging-face-source.ts:33` (on `@huggingface/hub`); mteb `packages/mteb/src/dependencies/datasets.ts:79,171` (its own fetch and cache); mteb `recipes/beir-keyword/beir.ts:66-83` (its own fetch into `$BEIR_DATA`) |
| Name the bytes that a load read, and see when they change    | retrieval-eval `packages/collection/src/sources/folder-source.ts:26`; context-compiler `apps/startup-credits/promptfoo/dataset/pages.ts:39-42`; offers-evals `packages/ipay-dataset/src/load/verified-texts.ts:44`                                                  |

Three caches hold the same Hub files in three layouts: `~/.cache/mteb/datasets`, `$BEIR_DATA`, and the cache of Python's `huggingface_hub`. The BEIR file names (`corpus.jsonl`, `queries.jsonl`, `qrels/<split>.tsv`) are written in four places, because each host that fetches the files must name them (#7851).

The owner ruled two splits on 2026-12-11:

- **Scope.** This paper covers the source half: read files at a place, with a name for their bytes. A type for a dataset of samples is not in it.
- **Pinning.** Every remote read names a commit. This reverses the rule of offers-evals of 2026-11-06, "read the latest rows, no version pinning" (offers-evals #7889).

## Now, later, never

| Now                                                                                                                                                                                                                                                                                                                                                                                                     | Later, and the event that brings it                                                                                                                                                                                          | Never                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `FileSystem`: `open(name)` gives Node's `FileHandle`, `snapshot()` names the bytes (ADRs 0012, 0015); `readDir(name)` lists a folder, as Go's `fs.ReadDirFS`, and `glob(fileSystem, pattern)` finds the files of a pattern, since @zukhruf/evals resolves Hugging Face `data_files` globs (ADR 0017, #8975); `readFile(fileSystem, name[, encoding])` reads a whole file, as Go's `fs.ReadFile` (#9001) | —                                                                                                                                                                                                                            | The datasets-server `/rows` API: it takes no revision.                                                                     |
| `DirFileSystem`: a folder on the disk                                                                                                                                                                                                                                                                                                                                                                   | `GitFileSystem`: a local repository at a commit, as capricious reads a past run from `<rev>:<path>` (`packages/cli/src/stages.ts:584`, retrieval-eval `packages/retrieval-eval/src/stages.ts:372` before the move of #8014). | A live store (SQL Server, SQLite, Apple Mail): the host freezes it into files first.                                       |
| `HfFileSystem` in `./hugging-face`: a Hub repository at a 40-character commit (ADR 0014)                                                                                                                                                                                                                                                                                                                | An archive at a URL, pinned by its sha256: BEIR's zips, as `ir_datasets` pins a download by `expected_md5`.                                                                                                                  | Parsing a format (BEIR, TREC, parquet, JSONL): `@zukhruf/evals/ranking`, hyparquet and the host do it.                     |
| `FileNotFoundError` (ADR 0013)                                                                                                                                                                                                                                                                                                                                                                          | A check of each Hub file against the sha256 that the Hub gives for an LFS file: the third objection of mteb's `docs/copied-code.md:13`.                                                                                      | A registry of named datasets, as `ir_datasets` and pyserini keep: the host names its repository and commit.                |
| A layout of `@zukhruf/evals/ranking` reads through it: `new BeirLayout({ split }).read(fileSystem)` (ranking ADR 0013)                                                                                                                                                                                                                                                                                  | An expected snapshot that `DirFileSystem` refuses to differ from, as `go.sum` and npm's `integrity` do: when a host keeps a lock of frozen data.                                                                             | Writing: a file system here only reads, as Go's `fs.FS` does. The write helpers of `@zukhruf/fs` write.                    |
|                                                                                                                                                                                                                                                                                                                                                                                                         |                                                                                                                                                                                                                              | Reading the environment (`HF_HOME`, `HF_TOKEN`): the package keeps its `layer:island` tag, so the host gives these values. |

## Read the files of a pinned tree (now a section of the README)

Make the file system once. Then give it to each format that reads a file of it, and record its snapshot beside the result.

```ts
import { getHFHubCachePath } from '@huggingface/hub';

import { BeirLayout, HfDatasetLayout } from '@zukhruf/evals/ranking';
import { DirFileSystem } from '@zukhruf/fs';
import { HfFileSystem } from '@zukhruf/fs/hugging-face';

// A Hub dataset at a commit, read through the cache of Python's huggingface_hub.
const scifact = new HfFileSystem({
  repo: { type: 'dataset', name: 'mteb/scifact' },
  revision: 'd56462d0e63a25450459c4f213e49ffdb866f7f9',
  cacheDir: getHFHubCachePath(),
});
const collection = await new BeirLayout({ split: 'test' }).read(scifact);
console.log(await scifact.snapshot());
// hf://datasets/mteb/scifact@d56462d0e63a25450459c4f213e49ffdb866f7f9

// A folder on the disk.
const backlog = new DirFileSystem('apps/agent-backlog/data/agent-backlog');
const judged = await new HfDatasetLayout({
  subset: 'duplicate',
  split: 'test',
}).read(backlog);
console.log(await backlog.snapshot());
// h1:<base64 of Go's directory hash of every file of the folder>
```

A host that keeps results keys them by the snapshot and by the part of the tree that it declares, such as the layout. Another split of the same commit is then another key (ADR 0015):

```ts
const layout = new BeirLayout({ split: 'test' });
// The layout names itself in toJSON(): {"format":"beir","split":"test"}.
const key = JSON.stringify({ snapshot: await scifact.snapshot(), layout });
```

A reader that is not a format opens a file itself and closes it with `await using`:

```ts
await using rows = await scifact.open('queries.jsonl');
for await (const line of rows.readLines()) console.log(JSON.parse(line)._id);
```

### Signatures

```ts
// @zukhruf/fs
import type { FileHandle } from 'node:fs/promises';

// @zukhruf/fs/hugging-face, with @huggingface/hub ^2.18.1 as an optional peer

export interface FileSystem {
  // Opens the file for reading. The name is relative, with "/" between its
  // folders, and valid as Go's fs.ValidPath says.
  open(name: string): Promise<FileHandle>;
  // Names the bytes of the whole file system: the same bytes give the same
  // snapshot.
  snapshot(): Promise<string>;
}

export class DirFileSystem implements FileSystem {
  constructor(root: string);
  readonly root: string;
  open(name: string): Promise<FileHandle>;
  // "h1:" and the base64 of Go's dirhash.Hash1 over every file under root.
  snapshot(): Promise<string>;
}

export class FileNotFoundError extends Error {
  readonly path: string; // the name that open was given
  readonly root: string; // the root of the file system
  // cause: the ENOENT or ENOTDIR of Node, or the Error of @huggingface/hub
}

export class HfFileSystem implements FileSystem {
  constructor(options: {
    readonly repo: {
      readonly type: 'dataset' | 'model' | 'space';
      readonly name: string;
    }; // ADR 0014, #7930
    readonly revision: string; // a 40-character commit
    readonly cacheDir: string;
    readonly accessToken?: string; // only for a gated or private repository
    readonly hubUrl?: string; // a mirror or a self-hosted Hub (ADR 0014)
  });
  readonly root: string; // hf://datasets/<name>@<revision>, as HfFileSystem of huggingface_hub writes it
  open(name: string): Promise<FileHandle>;
  snapshot(): Promise<string>; // the root
}
```

### What each call does underneath

| Call                                     | Underneath                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new DirFileSystem(root)`                | Nothing on the disk.                                                                                                                                                                                                                                                                                                                                                                                                   |
| `dir.open(name)`                         | Checks the name as `fs.ValidPath` of Go does (fs ADR 0009), then `open(join(root, name), 'r')` of `node:fs/promises`. `ENOENT` and `ENOTDIR` become `FileNotFoundError`.                                                                                                                                                                                                                                               |
| `dir.snapshot()`                         | Lists every file under `root` (`readdir` with `recursive: true`), sorts the names by their bytes, streams each file through sha256, and hashes the summary of lines `<hex>  <name>\n`, as `dirhash.Hash1` of Go does. Gives `h1:` and the base64 of that hash.                                                                                                                                                         |
| `new HfFileSystem(options)`              | Refuses a revision that is not 40 hexadecimal characters, and a `repo.name` that the Hub's naming rules refuse, with a `RangeError`. No request.                                                                                                                                                                                                                                                                       |
| `hf.open(name)`                          | Checks the name, then `downloadFileToCacheDir({ repo, path: name, revision, cacheDir, accessToken, hubUrl })`. A file that the cache has at this commit returns with no request (`download-file-to-cache-dir.ts:83-87` of `@huggingface/hub` 2.18.1). Else the Hub gives the file into `<cacheDir>/datasets--<owner>--<name>/blobs/`, with a link in `snapshots/<revision>/`. Then `open(path, 'r')`.                  |
| `hf.snapshot()`                          | Gives `root`. Git already names the bytes of a commit.                                                                                                                                                                                                                                                                                                                                                                 |
| `readFile(fileSystem, name[, encoding])` | Opens the file with `fileSystem.open`, reads it to the end and closes the handle, as Go's `fs.ReadFile` does. Rejects as `open` does.                                                                                                                                                                                                                                                                                  |
| `layout.read(fileSystem)`                | Reads each file of the layout in one streaming pass through `fileSystem.open` and keeps the queries and qrels in memory; the corpus stays in its files as a `Corpus` that opens its file again for each `get` and each iteration (ranking ADRs 0013, 0022). A split of `HfDatasetLayout` can be several files, and a glob resolves through `glob` (ADR 0017). The file names stay private to `@zukhruf/evals/ranking`. |

### Errors

| Error                               | When                                                                                                                                                                                                                                                   |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `FileNotFoundError`                 | `open` rejects with it when the file system has no file at the name: `ENOENT` or `ENOTDIR` on the disk, or no such path at the commit on the Hub. Its `path` is the name, its `root` the root, and its `cause` the error underneath (ADR 0013).        |
| `TypeError` `ERR_INVALID_ARG_VALUE` | `open` rejects with it when the name is not valid as `fs.ValidPath` of Go says, before any read or request (fs ADR 0009). `DirFileSystem.snapshot` rejects with it for a file name with a newline, as `dirhash.Hash1` of Go refuses one. Fix the name. |
| `RangeError`                        | `new HfFileSystem` throws it when `revision` is not a 40-character commit (pin the commit, ADR 0014), or when `repo.name` breaks the Hub's naming rules (#7930, #7964).                                                                                |

Every other error reaches the caller as it is: a folder that the process may not read (`EACCES`), and the `HubApiError` of `@huggingface/hub` for a refused token or a server error.

### What `@zukhruf/evals/ranking` changes

Ezz chose "Takes a FileSystem" over "Keep the folder path", then "Mapper + formats" over "Loader object only", on 2026-12-11. The static methods of `./ranking` go ([ranking ADR 0013](../../../../evals/docs/adr/ranking/0013-a-layout-reads-and-writes-a-test-collection-and-a-format-parses-and-stringifies-one-file.md)): a layout reads a test collection through a file system and writes it to a folder, and a format parses and stringifies one file. The values keep their constructors.

```ts
// Before
const collection = await TestCollection.read(folder.path, { format: 'beir', split: 'test' });
const qrels = Qrels.fromTrec(text);
await writeFile(path, run.toTrec());

// After
const collection = await new BeirLayout({ split: 'test' }).read(new DirFileSystem(folder.path));
const qrels = new TrecQrels().parse(text);
await writeFile(path, new TrecRun().stringify(run));
```

Changed 2026-12-13 ([ranking ADR 0014](../../../../evals/docs/adr/ranking/0014-a-test-collection-holds-ignore-identical-ids-and-refuses-a-judged-document-its-corpus-lacks-and-a-layout-reads-its-parts.md), #8018): `read` gives the parts of the split, `SplitData`, and the host builds the collection with its flag: `new TestCollection({ ...await new BeirLayout({ split: 'test' }).read(new DirFileSystem(folder.path)), ignoreIdenticalIds: false })`.

The calls move once, after the file systems ship: 56 calls of the static methods and 14 of the printers in the tests of `./ranking`, and six sites in retrieval-eval (#7893). `@zukhruf/evals` gets `@zukhruf/fs` as a dependency; both are in the base layer (root ADR 0001). #7851, an export of the BEIR file names for hosts that read the texts themselves, is no longer needed: no host reads them itself.

### The same concepts in other systems

| Concept                              | Other systems                                                                                                                                                                                                                                         |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A file system that opens a file      | Go [`io/fs.FS`](https://pkg.go.dev/io/fs#FS) `Open(name) (fs.File, error)`; .NET `IFileProvider` with `IFileInfo.CreateReadStream()` (`IFileInfo.cs:49` of dotnet/runtime); Python fsspec `AbstractFileSystem.open`; ML.NET `IMultiStreamSource.Open` |
| A folder as a file system            | Go [`os.DirFS`](https://pkg.go.dev/os#DirFS); fsspec `DirFileSystem`; .NET `PhysicalFileProvider`                                                                                                                                                     |
| A Hub repository as a file system    | `HfFileSystem` of huggingface_hub, with paths `hf://datasets/<repo-id>[@<revision>]/<path>` (`hf_file_system.py:371,386`); `hf_hub_download` gives a path in the cache                                                                                |
| A format that reads through a source | `ir_datasets`: `BeirQrels(qrels_dlc)` and `TrecQrels(qrels_dlc)` read `dlc.stream()` (`ir_datasets/formats/beir.py`, `trec.py`); ML.NET `TextLoader.Load(IMultiStreamSource)`                                                                         |
| A hash of a tree of files            | Go [`dirhash.Hash1`](https://pkg.go.dev/golang.org/x/mod/sumdb/dirhash#Hash1), the `h1:` of `go.sum`; npm's `integrity`; `ir_datasets` `expected_md5`; the commit of a git repository                                                                 |
| A whole file read from a file system | Go [`fs.ReadFile`](https://pkg.go.dev/io/fs#ReadFile) `ReadFile(fsys, name) ([]byte, error)`; fsspec `AbstractFileSystem.cat_file`; Node `readFile` of `node:fs/promises` on the disk                                                                 |
| A missing file                       | Go `fs.ErrNotExist`; Node `ENOENT`; huggingface_hub `EntryNotFoundError`; .NET `IFileInfo.Exists` false                                                                                                                                               |

### Why no npm package does it

| Candidate                        | Why it does not do the job (read 2026-12-11)                                                                                                                                                                                                                     |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@huggingface/hub` 2.18.1        | It owns the Hub requests and the cache, and `HfFileSystem` uses it. It has no file system type, and a missing file is a plain `Error` with no class or code (`download-file-to-cache-dir.ts:98`). `snapshotDownload` takes the whole repository, with no filter. |
| `@humanfs/core` 0.20.0           | A backend reads a whole file as `bytes(path): Promise<Uint8Array \| undefined>`, with no handle and no stream, so a corpus over the size of one string or a range read of parquet cannot go through it. It also writes, copies and deletes. No pin, no hash.     |
| `@platformatic/vfs` 0.5.0        | It mounts files into the `fs` of the process and patches `require` and `import` by default (`moduleHooks: true`). A package with the `layer:island` tag owns no such process state. It shims `node:vfs`, which Node 26.14 does not have.                         |
| promptfoo 0.127.0                | Its test loaders are not exported, and its `huggingface://` source reads the datasets-server with no revision.                                                                                                                                                   |
| `@crewhaus/eval-dataset` 0.8.3   | It does not load on Node (`ERR_MODULE_NOT_FOUND`; its `engines` names Bun only).                                                                                                                                                                                 |
| LangChain and LlamaIndex loaders | They load documents for RAG, with no pin and no hash.                                                                                                                                                                                                            |

Node 26.14 has no file system type and no `node:vfs` (probe of `builtinModules`, 2026-12-11).

### Who would use each part

| Consumer                                          | Today                                                                                                                          | After                                                                                              | Record                                                                  |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| retrieval-eval `packages/collection`              | `CollectionSource`, `FolderSource`, `HuggingFaceSource`, `folderFiles` (`collection-loader.ts:132`), `TestCollection.fromBeir` | `DirFileSystem`, `HfFileSystem`, `BeirLayout` and `JsonQrelsLayout`, `snapshot()`; `sources/` goes | #7893, done in retrieval-eval ae956d5                                   |
| mteb `recipes/beir-keyword/beir.ts`               | its own fetch into `$BEIR_DATA` (`:66-83`), `FILES` (`:32`), its own reader (`:89-127`)                                        | `HfFileSystem` and `BeirLayout`                                                                    | #7824, done in mteb 3a08945                                             |
| offers-evals `apps/sob`                           | the datasets-server pager `rowsOf` (`src/huggingface.ts:9`), at no commit                                                      | `HfFileSystem` at a commit, and its own row parser                                                 | #7889, done in offers-evals 6a42b9b (hyparquet reads the parquet files) |
| agent-plugin `skills/memory-curator/eval`         | its own BEIR and TREC reader (`data.ts:28-160`)                                                                                | `DirFileSystem`, `BeirLayout`, `TrecQrels` and `TrecRun`                                           | #7823                                                                   |
| mteb `packages/mteb/src/dependencies/datasets.ts` | its own Hub fetch and cache (`HubRepository`)                                                                                  | `HfFileSystem` for each file; its listing left with `loadDataset` (mteb 75a6ea8), so no `readDir`  | #6861, done in mteb efb94a8                                             |

Not users: the sha256 that context-compiler and offers-evals keep in each label names the one page or email that the label grades, a fact of the host. datahub is a company repository and never moves. deepagents `packages/evals/src/dataset/hf.ts` retires with deepagents #3881.

### Terms for `CONTEXT.md`

**File system**:
A tree of files that only reads. It opens a file by its name, lists the entries of a folder, and names the bytes that it holds with a snapshot. Go's `io/fs.FS` and `fs.ReadDirFS`.
_Avoid_: Source (it names no kind of thing), provider, VFS (a VFS mounts files into the process)

**Name**:
The path of a file inside a file system: relative, with `/` between its folders, valid as `fs.ValidPath` of Go says.
_Avoid_: Key, path (a path is a place on the disk)

**Revision**:
The 40-character commit of a Hub repository that an `HfFileSystem` reads, as the Hub and MTEB's task metadata name it.
_Avoid_: Branch and tag (they move), version

**Snapshot**:
The name of the bytes of a whole file system: Go's `h1:` directory hash of every file of a folder, or the `hf://` root of a Hub repository at its revision. The same bytes give the same snapshot.
_Avoid_: Checksum, fingerprint, version, stamp (a file stamp is the stat data of one file)

**Missing file** (grows): also a name that a Hub repository does not have at the revision.

## Recipes

1. [Read a test collection at a Hub commit](../../recipes/read-a-test-collection-at-a-hub-commit.md)
2. [Know when a result is stale](../../recipes/know-when-a-result-is-stale.md)
3. [Read parquet rows at a Hub commit](../../recipes/read-parquet-rows-at-a-hub-commit.md)
4. [Tell a missing file apart](../../recipes/tell-a-missing-file-apart.md)

## Decisions

- [ADR 0011](../../adr/0011-read-only-file-systems-are-part-of-zukhruf-fs-and-the-hugging-face-one-is-a-subpath-with-an-optional-peer.md): read-only file systems are part of `@zukhruf/fs`, and the Hugging Face one is a subpath with an optional peer.
- [ADR 0012](../../adr/0012-a-file-system-opens-a-file-by-its-name-and-gives-nodes-filehandle-as-gos-fs-fs-opens-an-fs-file.md): a file system opens a file by its name and gives Node's `FileHandle`, as Go's `fs.FS` opens an `fs.File`.
- [ADR 0013](../../adr/0013-a-missing-file-is-a-filenotfounderror-that-open-rejects-with.md): a missing file is a `FileNotFoundError` that `open` rejects with.
- [ADR 0014](../../adr/0014-a-hugging-face-file-system-reads-only-at-a-commit-through-the-cache-folder-that-the-caller-gives.md): a Hugging Face file system reads only at a commit, through the cache folder that the caller gives.
- [ADR 0015](../../adr/0015-a-snapshot-names-the-bytes-of-a-whole-file-system.md): a snapshot names the bytes of a whole file system.
