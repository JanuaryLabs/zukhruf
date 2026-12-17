# A missing file is a FileNotFoundError that open rejects with

Superseded in part on 2026-12-17 (#9032) for `HfFileSystem`, which is removed, and with it the match of the message of `@huggingface/hub` and the consequence that follows it. A host reads the Hub through a folder that `hf download` wrote, so a missing file is the `ENOENT` of a `DirFileSystem` ([ADR 0018](./0018-a-hugging-face-repository-is-read-through-the-hf-cli-into-a-folder.md)).

Status: Accepted 2026-12-11 (backlog #7891).

Decision-makers: the zukhruf session e4889382, from the leaders below. Ezz, on 2026-12-11: asked what `open` gives and what a missing file does, he chose "FileHandle + error" over "Text or undefined".

A reader of a test collection must tell a missing file apart from other failures: a folder with no `qrels/dev.tsv` has no dev split, and the reader names the file that is missing. The prototype in retrieval-eval gives `undefined` for a missing file. On the Hub, `@huggingface/hub` 2.18.1 throws a plain `Error` with the message `cannot get path info for <path>`, with no class and no code (`download-file-to-cache-dir.ts:98`; a probe of the survey, 2026-12-11).

| Leader          | A missing file                                    |
| --------------- | ------------------------------------------------- |
| Go              | `fs.ErrNotExist`, in an `fs.PathError`            |
| Node            | `ENOENT`, and `ENOTDIR` for a part that is a file |
| huggingface_hub | `EntryNotFoundError`, `RemoteEntryNotFoundError`  |
| .NET            | `IFileInfo.Exists` is false                       |

## Decision

- `open` rejects with `FileNotFoundError` when the file system has no file at the name. Its `path` is the name, its `root` is the root of the file system, and its `cause` is the error underneath.
- `DirFileSystem` turns `ENOENT` and `ENOTDIR` into it, as the glossary's "Missing file" says. Every other error of the disk, such as `EACCES`, reaches the caller as it is.
- `HfFileSystem` turns the `Error` whose message is exactly `cannot get path info for <name>` into it. Every other error, such as the `HubApiError` of a refused token, reaches the caller as it is.
- The caller tries the open and catches the class, as EAFP says. No method asks first whether a file exists.

## Considered Options

- **`undefined` for a missing file** (the prototype, `@humanfs/core`). A file system that gives a handle would then give `FileHandle | undefined`, and each caller would branch on the type. Go, Node and huggingface_hub reject.
- **Node's `ENOENT` as it is.** `HfFileSystem` would then make up a Node error code for a request to the Hub.
- **An `exists(name)` method.** It answers a different question than the open, and the file can go between the two calls. The open is cheap to try.

## Consequences

The match of the message is the only signal that `@huggingface/hub` 2.18.1 gives. A change of that message in a new release of `@huggingface/hub` makes a missing file a plain `Error` again, so a test of `HfFileSystem` opens a name that the repository does not have.

## Confirmation

- `@huggingface/hub` 2.18.1, `src/lib/download-file-to-cache-dir.ts:98`; the survey's probe printed `missing toCacheDir -> Error cannot get path info for nope.jsonl`.
- `packages/fs/CONTEXT.md`, "Missing file": `ENOENT` and `ENOTDIR`.
