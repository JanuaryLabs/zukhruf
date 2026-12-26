# A file system opens a file by its name and gives Node's FileHandle, as Go's fs.FS opens an fs.File

Amended on 2026-12-26 (#8994): a parquet reader takes a RandomAccessFile over the handle, and no host builds hyparquet's AsyncBuffer itself ([ADR 0025](./0025-a-random-access-file-fills-each-range-and-each-decoder-keeps-its-own-set-of-read-errors.md)). The text below is kept.

Status: Accepted 2026-12-11 (backlog #7891).

Decision-makers: the zukhruf session e4889382, from the leaders below. Ezz, on 2026-12-11: asked what `open` gives and what a missing file does, he chose "FileHandle + error" over "Text or undefined".

The readers of eval data need three kinds of read. A format reads a whole small file as text (the queries, the qrels). A loader reads a large corpus line by line, because a corpus can be larger than one string of V8. A parquet reader reads ranges of bytes (hyparquet's `AsyncBuffer.slice`). The prototype in retrieval-eval reads a whole file as a string (`CollectionSource.read(path): Promise<string | undefined>`), so only the first kind can go through it.

| Leader                  | What a source gives                                                                               | Source                                            |
| ----------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| Go                      | `fs.FS.Open(name)` gives an `fs.File` (`Stat`, `Read`, `Close`); `fs.ReadFile` is a helper on top | https://pkg.go.dev/io/fs#FS                       |
| .NET                    | `IFileInfo.CreateReadStream()`, and `PhysicalPath` when the file is on the disk                   | `IFileInfo.cs:27,49` of dotnet/runtime            |
| fsspec, huggingface_hub | `AbstractFileSystem.open`; `HfFileSystem.open`; `hf_hub_download` gives a path in the cache       | `hf_file_system.py:371` of huggingface_hub        |
| ir_datasets             | `dlc.stream()` and `dlc.path()`                                                                   | `ir_datasets/util/fileio.py`                      |
| ML.NET                  | `IMultiStreamSource.Open(index)` gives a `Stream`                                                 | `IMultiStreamSource.cs` of dotnet/machinelearning |

## Decision

- `FileSystem` is an interface with `open(name): Promise<FileHandle>`, where `FileHandle` is the one of `node:fs/promises`. The file opens for reading only.
- A `FileHandle` gives each kind of read: `readFile('utf8')`, `readLines()`, `readableWebStream()`, and `read(buffer, offset, length, position)` at a position. It has `Symbol.asyncDispose`, so the caller closes it with `await using` (probe on Node 26.14.0, 2026-12-11).
- A name is relative, with `/` between its folders, and valid as `fs.ValidPath` of Go says. Any other name rejects with a `TypeError` with the code `ERR_INVALID_ARG_VALUE` before any read or request, as for the files of a temporary directory ([ADR 0009](./0009-a-temporary-directory-writes-the-files-of-a-record-and-a-path-is-valid-as-go-fs-validpath-says.md)). Thus no name leaves the root.
- `FileSystem` is an interface, as `io/fs.FS` of Go and `IFileProvider` of .NET are, because each implementation writes both of its methods (ADR 0015).

## Considered Options

- **Read a whole file, as bytes or text** (the prototype, `@humanfs/core`). A corpus larger than one string, and a range read of parquet, cannot go through one buffer.
- **Give a local path** (`dlc.path()` of `ir_datasets`, `hf_hub_download`). Each Node reader takes a path, but a `DirFileSystem` gives a path with no read, so a missing file shows up later as an `ENOENT` of the reader and not as a `FileNotFoundError` of the file system. A path into the Hub cache also invites a write into the cache.
- **Give a stream only** (ML.NET). A parquet reader needs reads at a position.
- **An abstract class.** Each implementation writes both methods, so a base class holds no code.

## Consequences

The caller closes each handle. A format of `@zukhruf/evals` reads its files with `readFile('utf8')`, as today. A parquet reader builds hyparquet's `AsyncBuffer` from `stat()` and `read()` of the handle, in a few lines of the host.

## Confirmation

- `node --input-type=module -e "…"` on Node 26.14.0: a `FileHandle` has `Symbol.asyncDispose`, `readLines` and `readableWebStream`, and `open` of a missing path rejects with `ENOENT`.
- The sources of the leaders in the table, read 2026-12-11.
