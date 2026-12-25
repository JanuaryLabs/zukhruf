# A journal is an append-only JSON Lines file that drops a torn last line and refuses any other bad line

Superseded in part on 2026-12-25 (#10773) for the dependencies of decision 1. The package also depends on `@zukhruf/errors`, for the brand and the operational mark of `CorruptJournalError`.

Superseded in part on 2026-12-25 (#10688) for the write of an `append`, by the capricious session 769dd6c7. Decision 2: one `writeFile` writes the lines of all the appends that wait for the file, not of one. Decision 5: the cut of a torn last line comes once before each such write, not once for each `append`. Decision 7: the calls still run in their order through one `Lock`, but appends with no `read` or `remove` between them can share one turn of it. The rest stays true ([ADR 0004](./0004-appends-that-wait-for-the-file-go-into-it-in-one-write.md)).

Status: Accepted 2026-12-15 (backlog #8429).

Decision-makers: Ezz, on extracting the journal into a zukhruf package now, at the third place (the approved plan of #8429, step 2, 2026-12-15); the capricious session of #8429, from the leaders below, on the rest.

A run that dies at item 280 of 300 runs all 300 again when it keeps nothing. Three places keep the finished items of a list so that a rerun skips them:

1. meddit `apps/backend/evals/evidence-search/src/build/record-depths.ts`: `--partial` appends one JSON line for each recorded search (`appendFile`, line 568) and a rerun skips the ids that it holds (lines 142-153). A torn last line throws at the next run, and a new line after it glues to it.
2. meddit `record-cost-cuts.ts`, a copy of the same file (lines 121-127, 516).
3. capricious, the run stage of `@capricious/cli`, which keeps each answered query of a paid run (#8429).

That is strike 3 of the Rule of Three (root [ADR 0001](../../../../docs/adr/0001-zukhruf-is-a-layered-standard-library.md), rule 2). The design comes from the leaders, not from the copies:

| Leader                     | What it keeps                                                                                                                                                                                                 | Source                                                                                                                                                                                  |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| inspect_ai 0.3.297         | The eval log records each sample as it finishes. `eval_retry` reuses each sample with `error is None` and runs the rest.                                                                                      | `src/inspect_ai/_eval/eval.py:1711-1760`, `_eval/task/log.py:206-208`                                                                                                                   |
| Arize Phoenix client 5.0.0 | Each run of an experiment is posted as it ends. `resume_experiment` runs only the incomplete runs: missing or failed.                                                                                         | `phoenix/client/resources/experiments/__init__.py:1230-1389`                                                                                                                            |
| promptfoo 0.128.0          | Each result row is saved as it ends. `--resume` runs only the missing rows.                                                                                                                                   | `src/evaluator/engine.ts:1804-1856`                                                                                                                                                     |
| Redis 8.0.0                | An append-only file that ends part way loads, and is truncated at the last whole command. Corruption in the middle stops the server.                                                                          | `redis.conf:1508-1530`; `src/aof.c:1687-1691`                                                                                                                                           |
| Go, .NET                   | One JSON value per line: `json.Encoder.Encode` writes the value "followed by a newline character"; .NET 9 reads such a stream with `JsonSerializer.DeserializeAsyncEnumerable(stream, topLevelValues: true)`. | [encoding/json](https://pkg.go.dev/encoding/json#Encoder.Encode), [System.Text.Json](https://learn.microsoft.com/dotnet/api/system.text.json.jsonserializer.deserializeasyncenumerable) |

The leaders of evaluation keep a record for each item as it ends and rerun what the record lacks. The research of #8429 is in the capricious session's scratch report `run-retry-journal.md`, sections d, Conflicts and Risks.

## Decision

1. The package is `@zukhruf/journal`, in the base layer. Node's `fs.promises` does each step on the file. Its one dependency is `@zukhruf/async`, for `Lock`.
2. A journal is a JSON Lines file. `append(entry)` writes `JSON.stringify(entry)` and its newline in one `writeFile` of a handle that is open to append. The host appends an item when it finishes. It does not append a failed item, so a rerun does it again, as inspect_ai and Phoenix do.
3. A line counts only when its newline is in the file. `read()` drops the text after the last newline, also when that text is valid JSON. The writer writes the newline in the same write as the JSON, so only a crash leaves text after the last newline.
4. Any other line that is not JSON, or that `parse` refuses, throws `CorruptJournalError` with the path, the number of the line from 1, and the first error as its `cause`. Redis does the same: a torn end loads, corruption in the middle stops.
5. Each `append` cuts a torn last line off before it writes, as Redis truncates its file at load. Without the cut, the next line would glue to the torn text, and the line would be corrupt in the middle. The check reads the last byte of the file, and reads back further only when that byte is not a newline. Because each `append` checks, a write that failed part way in this process is cut too, as Redis truncates a short write (`src/aof.c:1259`). The cut is in the writer, so `read()` changes no file and can run beside a live writer.
6. The `Journal` takes `parse` in its constructor: `new Journal(path, schema.parse)`. The type of the entry is the type that `parse` gives, so `append` takes the same type, and an entry of another shape does not compile. The host keeps its schema.
7. The calls of one `Journal` run in the order of the calls, through one `Lock` of `@zukhruf/async`, which gives the lock to its callers in the order in which they came. Without it, a second `append` could read the size of the file in the middle of the first one's write, and cut its line. A host whose workers finish in any order can call `append` without waiting, and `remove` runs after the appends that were called before it.
8. `remove()` deletes the file with `rm(path, { force: true })`. A missing file reads as no entries, and its removal is no error.
9. A journal has one writer. The package has no lock between processes: the host already owns the work, for example through the file lock of `@zukhruf/incremental`'s pipeline.

## Considered Options

- **`@zukhruf/checkpoint` with a keyed `MapState`.** It commits all or nothing, and its identity rule fits. But it needs a store with tables that the host applies, and its position and trackers model an ordered stream (checkpoint ADR 0010). A run finishes its items out of order, so only the map state would be used. The research of #8429 ranked it third.
- **`@alcalzone/jsonl-db` 4.0.4.** A key-value database with a lock file and compaction. A torn last line fails the open, or `ignoreReadErrors` skips every bad line, also one in the middle (`src/lib/db.ts:447-476`). It parses no entry.
- **`read(parse)`, with `parse` on each read.** `append` would then take any value, and nothing would tie the type of what is written to the type that is read.
- **Drop any last line that does not parse.** A complete last line that `parse` refuses is not torn: the newline proves that its write ended. Dropping it would hide a wrong path or a changed shape.
- **Truncate in `read()`.** A read would change the file, and a read beside a live writer would cut the line that the writer is writing.
- **A cut before the first `append` of a `Journal` only, kept in a flag.** It saves a `stat` and a one-byte read on each later `append`. But it misses a write that failed part way in this process, and a field that records a phase breaks the workspace lint `zukhruf/no-phase-flag`.
- **A promise chain in a field as the queue.** The workspace lint `zukhruf/no-promise-field` refuses it; `Lock` gives the same order.
- **A class that holds the file open, with `Symbol.asyncDispose`.** An open and a close for each finished item cost little beside an item that runs a query. The host would have to dispose the journal on each path.

## Consequences

- meddit's two `--partial` files and capricious's run stage move onto the package (#8429, step 5 of its plan). Their copies go.
- A host gives `parse`. A zod schema's `parse` fits as it is.
- The whole file is read into memory by `read()`. A journal holds the items of one piece of work, such as a few hundred queries.

## Confirmation

- `src/journal.test.ts`, 17 black-box tests through `src/index.ts` on files made with `TemporaryFiles` of `@zukhruf/fs`: a missing file, the order of the file and the entries of `parse`, a torn last line that is JSON and one that is not, a bad middle line (line 2, `SyntaxError` cause), a last line with its newline that `parse` refuses, the cut of a torn last line, of a torn line longer than one 64 KiB read, of a file with no newline, the folder, the order of 50 appends without a wait, an entry that JSON cannot hold, and the removal.
- Eleven mutants of `src/journal.ts`, each caught by at least one test (2026-12-15): keep the torn line, no cut, a cut one byte short, the last-byte check inverted, a read of the last chunk only, an `append` outside the lock, `rm` without `force`, a missing file that throws, line numbers from 0, no folder, no `parse`.
