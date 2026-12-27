# A random access file fills each range, and each decoder keeps its own set of read errors

Superseded in part on 2026-12-27 (#11270) for the place of the decoder of evals. `@zukhruf/evals` deleted its Parquet reader in f6504c060. Its `Decoder`, with its set of read errors and the check of the footer, is in `packages/collections/src/parquet-file.ts` of `@capricious/collections`, in the [capricious repo](https://github.com/ezzabuzaid/capricious). The [ledger of that package](https://github.com/ezzabuzaid/capricious/blob/main/packages/collections/docs/copied-code.md) keeps the pair now. The other place, `OpenFile` of elt, is unchanged, and so is the decision: each decoder keeps its own set ([ranking ADR 0030](../../../evals/docs/adr/ranking/0030-evals-holds-judgments-runs-and-measures-and-no-test-collection.md)). The text below is kept.

Amended on 2026-12-26 (#11465): `slice` also refuses a `start` or an `end` that is no whole number, with the same `TypeError`, where `NaN` gave an empty range with no error. The first version left this out, because the refusal alone made `@zukhruf/evals` end the process for more damaged Parquet files: hyparquet does not await every read that it starts. It ships with the check of the footer in `@zukhruf/evals`, which refuses such a file before the first read of a column. The text below is kept.

Status: Accepted 2026-12-26 (backlog #8994, #10586).

Decision-makers: Ezz, on 2026-12-26, on the public surface: "fs gets three public parts: a folder walk, a file that replaces a path when whole, a range reader. Go?" He chose "All three". The zukhruf sessions of #11270 decided the shape from the leaders, and that the set of read errors stays in each decoder.

hyparquet reads a Parquet file by ranges. Three places gave it a reader over an open `FileHandle`: `asyncBuffer` of `@zukhruf/evals`, `OpenFile` of the Parquet codec of elt, and `recordsOf` of offers-evals. The first two filled a range by reads of at most 1 GiB. The third asks for a range in one read, so a short read fails it, and it cannot read 2 GiB (#10586).

The two decoders, of evals and of elt, also remember each error of a read. hyparquet throws an `Error`, a `TypeError` or a `RangeError` for damaged bytes, so a decoder calls each error of a decode bad data, except the errors that it remembered. Backlog #8994 listed this memory among what moves to this package.

## Decision

`@zukhruf/fs` exports `RandomAccessFile`, which reads ranges of an open file, and `UnexpectedEndOfFileError`:

```ts
const file = new RandomAccessFile(handle, {
  path: name,
  byteLength: size,
  signal: undefined,
});
const rows = await parquetReadObjects({ file });
```

- **It is an `AsyncBuffer` of hyparquet by its members**, `byteLength` and `slice(start, end?)`. This package does not depend on hyparquet.
- **The caller gives the handle and the size**, and closes the handle. A smaller `byteLength` is a section from the start of the file, as in Go's `io.SectionReader`. A larger one ends in the error below.
- **`slice` fills the range or rejects.** It reads in a loop, at most 1 GiB each time: Node refuses a read of 2 GiB, and Linux gives less.
- **A file that ends too early is an error of its own**, `UnexpectedEndOfFileError`. An `end` past `byteLength` gives it before any read or allocation. A `start` past `byteLength` with no `end` gives it too, as an offset past the end of Go's `io.SectionReader` gives `EOF`. A read of 0 bytes gives it before the range is full. It is operational: a person can get the file again.
- **An argument that names no range is a `TypeError`** with the code `ERR_INVALID_ARG_VALUE`: a `byteLength` that is no whole number of 0 or more, a `start` below 0, or an `end` before `start`. A `byteLength` of `NaN` would give an empty range with no error.
- **`signal` is in the constructor**, because hyparquet calls `slice` with a start and an end only. The key is required and can be `undefined`. The signal stops a range before its first read and after each one, with its reason.
- **An error of the read reaches the caller as it is.**
- **The set of read errors stays in each decoder.** The set answers "was it the read or the bytes?", and the two decoders give one case another answer on purpose. When the memory for a page is not there, elt counts a failed read, and evals refuses the file as bad data. Each set is a few lines, and it changes with its decoder.

## Considered Options

- **One set of read errors in this package.** It must take the side of one decoder for a lack of memory, or take an option for each. That error comes from the decompressor, which this class never sees.
- **One class of this package around each failed read.** It hides the code of the disk's error, such as `EIO`, which every other function of this package gives as it is.
- **An async function that asks the handle for its size.** elt makes one reader for each read, with the signal of that read, and already has the size.
- **A path in place of the handle**, as `asyncBufferFromFile` of hyparquet and `openAsBlob` of Node take. A `FileSystem` gives a handle. An open handle also reads the old file after a rename puts a new one at the path.
- **A range with fewer bytes at the end of the file**, as `read` of Node gives. A decoder then reads the missing part as damaged data.

## Consequences

- A Parquet file that is cut while `@zukhruf/evals` reads it gives an `UnexpectedEndOfFileError`, where it gave a plain `Error`. Its message keeps the old sentence and adds what to do.
- elt and offers-evals still hold their readers. They change after the release that has this class.
- The set of read errors is in two places, `Decoder` of evals and `OpenFile` of elt. The [ledger of evals](../../../evals/docs/copied-code.md) keeps the pair.
- A range must fit in memory.

## Confirmation

- `src/random-access-file.test.ts` holds each point: the ranges of a real file, a file that is cut after the open, an `end` past `byteLength`, also one too long for the memory, the refused arguments, reads that give fewer bytes than asked, and a signal that is aborted before the first read, between two reads and during the last one.
- The limit of 1 GiB: a range of 2 GiB over a handle that says that it read all it was asked for gives two reads of 1 GiB. The process used 63 MB for it, and 61 MB for 3 GiB, since nothing touches the memory of the range (Node 26.15.0, Linux 6.18).
- Mutations of the code, each of which failed a test: no loop, a read of 2 GiB, no check of `end`, a read of 0 bytes that ends the range short, no look at the signal before the first read, after a read or after the last one, a `byteLength` of `NaN`, 1.5 or -1 that is taken, a `start` below 0 or an `end` before `start` that is taken, a wrong position or offset of the second read, and an error that is not operational or has no path. A read of 0 bytes that is asked again for ever makes the test of the cut file hang until its timeout.
- The Parquet tests of `@zukhruf/evals` passed on the new reader. One expected text changed: that of the file that is cut.
- The leaders:
  - hyparquet 1.35.2, `src/types.d.ts:134-137`: `AsyncBuffer` is `byteLength` and `slice(start, end?)`. `src/node.js:15-21`: `asyncBufferFromFile` takes a path and opens it for each range.
  - Go, `src/io/io.go:486`, `:542-556`: `NewSectionReader(r, off, n)` takes the length from the caller. `:46-48`, `:321-325`: `ReadAtLeast` gives `ErrUnexpectedEOF` for a file that ends early.
  - .NET, `RandomAccess.cs:104-113`: it reads a handle at an offset, can give fewer bytes, and takes a `CancellationToken`. `Stream.cs:341-347`: `ReadExactly` throws `EndOfStreamException`.
  - Node 26.15.0, `doc/api/fs.md:561`: "the end-of-file is reached when the number of bytes read is zero".
