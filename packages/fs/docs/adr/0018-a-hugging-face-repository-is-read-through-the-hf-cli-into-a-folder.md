# A Hugging Face repository is read through the hf CLI into a folder

Amended on 2026-12-25 (#10225) by Ezz, who chose "Yes, throw": `new DirFileSystem('')` throws a `TypeError` with the code `ERR_INVALID_ARG_VALUE`. A host gives it the trimmed output of `hf download`, and before, an empty output made `open` and `readDir` read the working directory, while `snapshot` rejected with `FileNotFoundError`. Go's `os.DirFS` refuses an empty root too, with "os: DirFS with empty root" at each open (`src/os/file.go:848` of Go 1.26.10). `.` is the root for the working directory.

Status: Accepted 2026-12-17 (backlog #9032).

Amended on 2026-12-24 (#9902): the workflow that installs `huggingface_hub` is `.github/workflows/check-and-test.yml`, which was `ci.yml`.

Decision-makers: Ezz, on 2026-12-17: asked whether to keep `HfFileSystem` or make Python's `hf` a runtime need of the Node libraries so that it can go, he chose "Spawn hf" ("I do not want to plug copy things and make a package out of them. I also would like to utilize the available packages like the CLI or the client as much as possible"). He ruled the same day that no code is kept for backward compatibility: the consumers follow the package. The zukhruf session 8e7070b8 decided the rest from the evidence below.

`HfFileSystem` of `@zukhruf/fs/hugging-face` was our glue over `@huggingface/hub`: it checked the repository name with a port of `validate_repo_id`, checked the commit, turned one error message of `downloadFileToCacheDir` into a `FileNotFoundError` ([ADR 0013](./0013-a-missing-file-is-a-filenotfounderror-that-open-rejects-with.md)), read the `X-Error-Code` header of `listFiles` for a missing folder ([ADR 0017](./0017-a-file-system-lists-a-folder-and-matches-a-glob-as-go-io-fs-does.md)), and kept a listing cache of its own. The vendor's CLI already does each part:

- `hf download <repo> --repo-type dataset --revision <commit> --include <glob> --format quiet` downloads the files that the globs name, at the commit, into the cache of huggingface_hub, and prints one line: the folder of the commit in the cache (`snapshot_download` with `allow_patterns`, `cli/download.py:177-205` and `cli/_output.py:201-218` of huggingface_hub 2.7.0). The folder holds each file as a link to its blob, and nothing else (`file_download.py:899-901`).
- huggingface_hub takes a file lock for each file that it downloads (`WeakFileLock`, `file_download.py:1262-1286` and `:1449` of 2.7.0). `@huggingface/hub` 2.17.11 wrote every process to the same `<blob>.incomplete` and renamed it with no lock, which failed vector-decisions in CI (#4457); the CLI has no such race.
- `@huggingface/hub` has no file system: it reads one file with `downloadFile` or `downloadFileToCacheDir`, the call that this glue wrapped, and its `snapshotDownload` downloads every file of a repository with no filter (`snapshot-download.ts:16` of 2.18.1, [ADR 0014](./0014-a-hugging-face-file-system-reads-only-at-a-commit-through-the-cache-folder-that-the-caller-gives.md)). Thus the CLI, and not the JS client, is the tool.

## Decision

- `HfFileSystem`, `HfFileSystemOptions` and the export `./hugging-face` are removed, and so is the optional peer `@huggingface/hub`.
- A host reads a Hugging Face repository at a commit in two steps: `hf download` with `--revision <40-character commit>`, `--include` for each glob and `--format quiet`, then a `DirFileSystem` on the folder that it prints.
- The host reads the folder of the cache, not a folder of `--local-dir`. `--local-dir` also writes `.cache/huggingface/download/<name>.metadata` into the folder, with the time of the download (`write_download_metadata`, `_local_folder.py:435-447` of 2.7.0), and `DirFileSystem.snapshot()` hashes every file under the root, dot folders too, so each download of one commit would give another snapshot and break [ADR 0015](./0015-a-snapshot-names-the-bytes-of-a-whole-file-system.md). The snapshot hashes the bytes that a link of the cache points at, as Go's dirhash does (`src/dir-file-system.test.ts`), so two downloads of the same files at the commit give the same snapshot. `--local-dir` is right only for a folder that nothing takes a snapshot of.
- The pin of [ADR 0014](./0014-a-hugging-face-file-system-reads-only-at-a-commit-through-the-cache-folder-that-the-caller-gives.md) stays: every remote read names a commit (Ezz, 2026-12-11). `hf download` also takes a branch or a tag, so the rule `zukhruf/no-unpinned-hf-download` of `@zukhruf/eslint` (0e3bfbcd) reports an `hf download` in an Nx target whose `--revision` is not a full lowercase commit. A check holds the pin, where the `RangeError` of the constructor held it before.
- `FileNotFoundError` keeps its shape. A name that the download did not bring is no file in the folder, so `DirFileSystem` rejects with it, and its `cause` is `ENOENT`.

## Considered Options

- **Keep `HfFileSystem`.** It is glue that we own and test over a client that has no file system of its own, and its missing-file signal is the match of an error message ([ADR 0013](./0013-a-missing-file-is-a-filenotfounderror-that-open-rejects-with.md), Consequences). The CLI is maintained by the Hub's own team.
- **`snapshotDownload` of `@huggingface/hub`, then a `DirFileSystem`.** It takes no filter, so a large repository comes whole.
- **A `FileSystem` that spawns `hf` for each `open`.** A process for each file, and the CLI already writes the folder that a `DirFileSystem` reads.
- **`hf download --local-dir <folder>`, then a `DirFileSystem`.** The folder holds the `.metadata` files of the download, with its time, so its snapshot changes with each download.

## Consequences

- Python's huggingface_hub, with its `hf` CLI, is a need of each host that reads the Hub. zukhruf's CI already installs it for vector-decisions (`pipx install huggingface_hub==2.8.0` in `.github/workflows/ci.yml`).
- A run that has the folder reads offline, also a glob: `readDir` of a `DirFileSystem` reads the disk, where `readDir` of `HfFileSystem` asked the Hub API each time ([ADR 0017](./0017-a-file-system-lists-a-folder-and-matches-a-glob-as-go-io-fs-does.md), Consequences).
- The snapshot of the folder of a commit is the `h1:` hash of its files ([ADR 0015](./0015-a-snapshot-names-the-bytes-of-a-whole-file-system.md)), no longer the `hf://` root.
- The cache has one folder for each commit, and it holds every file of the commit that any download on the machine brought (`file_download.py:899-901`). A download with more globs adds files to the folder, so the snapshot changes with them, and two machines whose downloads named other globs give two snapshots of one commit.
- huggingface_hub keeps the cache under `HF_HOME` or `HF_HUB_CACHE`; the host sets them, as it sets `HF_TOKEN`.
- The recipes "Read a test collection at a Hub commit" and "Read parquet rows at a Hub commit" are removed; "Tell a missing file apart" reads a folder.
- The consumers move in their own repositories: agent-backlog #9027, capricious #9028, offers-evals #9029, mteb #9030, deepagents #9013.

## Confirmation

- huggingface_hub 2.7.0 as installed by `uv tool` (`hf version`, 2026-12-17): `cli/download.py:177-191` (`snapshot_download(allow_patterns=include)`), `cli/download.py:202-205` and `cli/_output.py:201-218` (`--format quiet` prints the path alone), `_snapshot_download.py:565` (it returns the folder of the commit when no `--local-dir` is given), `file_download.py:1262-1286` and `:1449` (`WeakFileLock`), `_local_folder.py:435-447` (`write_download_metadata` writes the commit, the etag and `time.time()`).
- A probe of `hf download mteb/scifact --include 'qrels/*' 'queries.jsonl'` (2.7.0, 2026-12-17): the CLI warned "Ignoring `--include` since filenames have been explicitly set", so each glob needs its own `--include`.
- #4457 and its fix 86c43432: the race of `downloadFileToCacheDir` of `@huggingface/hub` 2.17.11 on a cold cache.
- A probe of `hf download markrussinovich/venn-1 --revision e618a6919e5a15c6ced46c9874424363c2955283 --include 'assets/config.json' --format quiet` (2.7.0, 2026-12-17) printed only `<HF cache>/hub/models--markrussinovich--venn-1/snapshots/e618a6919e5a15c6ced46c9874424363c2955283`, and the folder held no `.metadata` file.
- `npx nx run fs:typecheck`, `fs:test` and `fs:api-report` after the removal (#9032).
