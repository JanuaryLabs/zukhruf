# A Hugging Face file system reads only at a commit, through the cache folder that the caller gives

Superseded on 2026-12-17 (#9032) by [ADR 0018](./0018-a-hugging-face-repository-is-read-through-the-hf-cli-into-a-folder.md): `HfFileSystem` is removed. A host downloads a repository at a commit with `hf download --revision <commit> --local-dir <folder>` and reads the folder with a `DirFileSystem`. The pin stays, held by the rule `zukhruf/no-unpinned-hf-download` of `@zukhruf/eslint`.

Amended on 2026-12-11 (#7930): `repo` is `{ type: 'dataset' | 'model' | 'space'; name }` and no longer `RepoDesignation` of `@huggingface/hub`. A bucket has no commits and `downloadFileToCacheDir` refuses it, and a string such as 'dataset/x' failed only at the first open; the compiler now refuses both. Ezz chose "Object form only" over "Keep strings, check".

Amended on 2026-12-11 (#7891): `HfFileSystem` also takes `hubUrl`, the base URL of the Hub, which `@huggingface/hub` names `hubUrl` and Python's `HfFileSystem` names `endpoint`, for a mirror or a self-hosted Hub. When it is not given, `@huggingface/hub` uses its own Hub URL; the package does not repeat it. Ezz chose "Add hubUrl option" over "Real Hub in tests", so the tests of `HfFileSystem` run offline against a local fake Hub.

Status: Accepted 2026-12-11 (backlog #7891).

Decision-makers: Ezz, on 2026-12-11, for the pin: asked which revisions a remote source may read, he chose "Pin everything" ("every remote read names a commit; reverses the offers-evals no-pin ruling") over "Pin collections only" and "Main allowed, hash recorded". The zukhruf session e4889382 decided the rest from the evidence below.

A branch of a Hub repository moves. When the files of a test collection change on `main`, its qrels grade text that is no longer there, and the scores move with no change to the system under test. retrieval-eval refuses a revision that is not a commit (`hugging-face-source.ts:19`, #7686). On a commit, `downloadFileToCacheDir` of `@huggingface/hub` 2.18.1 gives a file that the cache holds with no request (`download-file-to-cache-dir.ts:83-87`). On a branch it asks the Hub first (`pathsInfo`, line 91), so it cannot read offline, and mteb rejected it for that reason (mteb `packages/mteb/docs/copied-code.md:13`).

## Decision

- `new HfFileSystem({ repo, revision, cacheDir, accessToken })` refuses a `revision` that is not 40 hexadecimal characters with a `RangeError` that names the repository and the revision.
- `repo` is the `RepoDesignation` type of `@huggingface/hub`, so a dataset, a model and a space are each a repository.
- `revision` keeps the name that the Hub, huggingface_hub and MTEB's task metadata (`dataset.revision`) give it, so a caller copies it from there.
- `cacheDir` has no default. A host that shares the cache of Python's huggingface_hub gives `getHFHubCachePath()` of `@huggingface/hub`, which reads `HF_HOME` and `HF_HUB_CACHE`. The package reads no environment ([ADR 0011](./0011-read-only-file-systems-are-part-of-zukhruf-fs-and-the-hugging-face-one-is-a-subpath-with-an-optional-peer.md)), and a path is an input ([root ADR 0004](../../../../docs/adr/0004-a-library-that-waits-takes-the-clock-as-an-input.md) for the clock, the same rule).
- `accessToken` is given only for a gated or private repository.
- `root` is `hf://datasets/<name>@<revision>` for a dataset, in the form of `HfFileSystem` of huggingface_hub (`hf_file_system.py:386`).

## Considered Options

- **Any revision, `main` by default, as `@huggingface/hub` takes.** Ezz ruled it out: every remote read names a commit.
- **Pin only test collections, and let a dataset of samples read `main`.** It kept the 2026-11-06 rule of offers-evals. Ezz chose the pin for each read.
- **The option name `commit`.** It says the rule, but the Hub and MTEB write `revision`, and the check says the rule at the first wrong value.
- **`snapshotDownload` of the whole repository at the commit, then a `DirFileSystem` on its folder.** It downloads every file of the repository (`snapshot-download.ts:16`) and takes no filter, so a large repository comes whole.
- **Read `HF_HOME` in the package.** The package keeps its `layer:island` tag.

## Consequences

The datasets-server `/rows` API is never a backend: it takes no revision. offers-evals reads its dataset at a commit (#7889). A host passes `cacheDir` in each construction. Two hosts that give the same folder share one cache with Python's huggingface_hub.

## Confirmation

- `@huggingface/hub` 2.18.1, `src/lib/download-file-to-cache-dir.ts:83-87` (a cached commit returns its path) and `:91` (a request to `pathsInfo` otherwise), read 2026-12-11; `npm view @huggingface/hub version` gives 2.18.1.
- retrieval-eval `packages/collection/src/sources/hugging-face-source.ts:19`, and mteb `packages/mteb/docs/copied-code.md:13`.
- huggingface_hub `src/huggingface_hub/hf_file_system.py:386`: `hf://datasets/<repo-id>[@<revision>]/<path/in/repo>`.
