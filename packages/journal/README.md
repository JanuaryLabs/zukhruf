# @zukhruf/journal

A journal keeps the finished items of a piece of work in a file, so that a rerun after a crash skips them. The file is append-only JSON Lines: one entry for each finished item, written as the item finishes. The host names the file and puts the identity of the work in the name, so a changed piece of work starts a new journal. When the work is done, the host removes the journal.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```sh
npm install @zukhruf/journal
```

The program answers four queries. It stops after two answers in each run, as a crash would. The second run skips the two answers that the journal holds, answers the rest, and removes the journal.

```ts title="answer.ts"
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { z } from 'zod';

import { Journal } from '@zukhruf/journal';

const config = { model: 'm1' };
const key = createHash('sha256')
  .update(JSON.stringify(config))
  .digest('hex')
  .slice(0, 12);
const Answer = z.object({ query: z.string(), answer: z.string() });
const journal = new Journal(
  join(tmpdir(), 'answers', `${key}.jsonl`),
  Answer.parse,
);

const queries = ['q1', 'q2', 'q3', 'q4'];
const done = new Map(
  (await journal.read()).map((entry) => [entry.query, entry]),
);
console.log('in the journal:', [...done.keys()]);
let calls = 0;
for (const query of queries) {
  if (done.has(query)) continue;
  if (calls === 2) {
    console.log('stopped after', [...done.keys()]);
    process.exit(1);
  }
  calls += 1;
  const entry = { query, answer: `${config.model}:${query}` };
  await journal.append(entry);
  done.set(query, entry);
}
console.log(queries.map((query) => done.get(query)?.answer));
await journal.remove();
```

Output of two runs:

```
$ node answer.ts
in the journal: []
stopped after [ 'q1', 'q2' ]
$ node answer.ts
in the journal: [ 'q1', 'q2' ]
[ 'm1:q1', 'm1:q2', 'm1:q3', 'm1:q4' ]
```

## Read the finished items

`read()` gives the entries in the order of the file. A missing file has no entries.

The `parse` function of the journal makes the entry of the JSON value of each line, or throws. The `parse` of a zod schema fits as it is. The type of the entry is the type that `parse` gives, so `append` takes the same type.

A crash can stop a write in the middle of a line. A line counts only when its newline is in the file, so `read()` drops the text after the last newline, also when that text is valid JSON. Any other line that is not JSON, or that `parse` refuses, throws `CorruptJournalError` with the file and the number of the line ([ADR 0001](./docs/adr/0001-a-journal-is-an-append-only-json-lines-file-that-drops-a-torn-last-line-and-refuses-any-other-bad-line.md)).

## Add a finished item

`append(entry)` writes the entry as one line of JSON with its newline, and resolves when the line is in the file. Call it once the item is finished, with what a rerun needs to skip the item. Do not append a failed item: a rerun does it again.

- The appends that are called while the file is busy go into it together, in one write, in the order of the calls ([ADR 0004](./docs/adr/0004-appends-that-wait-for-the-file-go-into-it-in-one-write.md)). So several workers that each wait for their `append` share writes. An `append` that is alone is written at once.
- Each write first cuts a torn last line off the file, so the new line starts a line of its own. It reads the last byte of the file for that, and more only when that byte is not a newline. It makes the folder of a missing file.
- When a write fails, each `append` in it rejects with the same error. The file can still hold the first lines of that write, each a whole entry, so a `read` can give an entry whose `append` rejected, and gives it twice when the host appended it again.
- The calls of one `Journal` run in the order of the calls, also when the caller does not wait for each `append`. A `read` or `remove` waits for the calls before it.
- An entry that `JSON.stringify` refuses rejects with its error, such as the `TypeError` for a `bigint` or a cycle, and writes nothing. For `undefined`, a function, a symbol, or an object whose `toJSON` gives `undefined`, `JSON.stringify` gives no text, and `append` rejects with a `TypeError`. An entry whose JSON text is longer than V8's longest string (about 512 MB) rejects with a `RangeError`. The other appends are not affected. On Node 26, a host's own `JSON.stringify(value)` ends the process when the value holds one text of 256 MiB or more ([nodejs/node#66489](https://github.com/nodejs/node/issues/66489)); for such values, write `JSON.stringify(value, null)`, as `append` does. JSON changes some values with no error: `NaN` and `Infinity` become `null`, and a field that is `undefined` or a function is left out.
- `append` does not call fsync. A crash of the process loses no line whose `append` resolved. A crash of the operating system or a power loss can lose the last lines, and their items run again ([ADR 0003](./docs/adr/0003-an-append-does-not-call-fsync.md)).

## Name the journal after the work

The host puts each fact of the identity of the work into the path: the input, the code, the config, and the shape of the entries. A change of one of them gives a new path, so a rerun of changed work starts empty and never skips an item with a stale result. The journal compares nothing with the work ([ADR 0002](./docs/adr/0002-the-host-puts-the-identity-of-the-work-in-the-path-and-the-journal-checks-no-binding.md)).

A host that keeps one journal for each piece of work deletes the journals of other keys when it starts, for example each `<name>.*.jsonl` except the current key.

## Remove the journal when the work is done

`remove()` deletes the file. Call it after the result of the whole work is safe, for example after the output file is written. A missing file is no error.

## What a call does underneath

| Call                       | Underneath                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new Journal(path, parse)` | Nothing on the disk.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `read()`                   | Closes the open group, and waits for the calls before it. `readFile(path, 'utf8')`; `ENOENT` gives `[]`. Splits on `\n`, drops the text after the last newline, and gives `parse(JSON.parse(line))` for each line.                                                                                                                                                                                                                                                                                                                       |
| `append(entry)`            | `JSON.stringify(entry, null)` at the call; when it throws, or gives no text (`undefined`), `append` rejects and joins no group. Joins the open group, or opens one, whose write waits for the calls before it. The write closes the group. Then, once for the group: `open(path, 'a+')`, with `mkdir(dirname(path), { recursive: true })` first on `ENOENT`. Reads the last byte; when it is not `\n`, reads back in 64 KiB chunks to the last `\n` and truncates there. One `writeFile` of all the lines of the group. Closes the file. |
| `remove()`                 | Closes the open group, and waits for the calls before it. `rm(path, { force: true })`.                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

## Errors

An **operational** error is one that a person can fix without a change of the program. `report` of [@zukhruf/errors](../errors/README.md) gives a host its message, and the stack text of any other error. Of the errors in this table, only `CorruptJournalError` is operational. `instanceof CorruptJournalError` also recognizes the error of another copy of this package.

| Error                 | When                                                                                                                                                                                           | What the caller does                                                                                                                                                                                                                                            |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CorruptJournalError` | `read()` found a line with its newline that is not JSON, or that `parse` refused. `cause` holds the first error.                                                                               | Operational: the message names the file and the line. Repair that line. Or, when the work can be done again, `remove()` the journal, which loses every entry in it, and run the work from the start. When the entries changed their shape, change the path too. |
| `TypeError`           | `append` got an entry that has no JSON text: `undefined`, a function, a symbol, or an object whose `toJSON` gives `undefined`. For a `bigint` or a cycle, it is the error of `JSON.stringify`. | Give `append` a value that JSON can hold. Nothing was written, and the other appends are not affected.                                                                                                                                                          |
| `RangeError`          | The JSON text of the entry of an `append`, or of all the entries that go in one write, is longer than V8's longest string (about 512 MB). Or the file that `read()` reads is longer than that. | Append a smaller entry, or wait for each `append` before the next. Nothing was written. A file that is too long still holds every entry: read it by line.                                                                                                       |
| Node's `fs` errors    | The file cannot be read, written or deleted (`EACCES`, `ENOSPC`, `EISDIR`).                                                                                                                    | Fix the file system. A failed `append` can leave its line in the file, and at most a torn last line, which the next write cuts off.                                                                                                                             |

## What the package does not do

- **It does not keep a second writer out.** A journal has one writer. Two processes that append to one file can mix their lines. The host makes sure that one run at a time owns the work, for example with the `FileLock` of `@zukhruf/fs`.
- **It does not key the entries.** The entries are a list in the order of the file. The host makes its own map, from the id of the item to its entry.
- **It does not compact the file.** A journal lives for one piece of work, and `remove()` ends it.
- **It does not check that the journal belongs to the work.** The identity is in the path ([ADR 0002](./docs/adr/0002-the-host-puts-the-identity-of-the-work-in-the-path-and-the-journal-checks-no-binding.md)).

## Who uses it

| Consumer                                                                                                                                                                                                                                                                                                                                        | How                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Record |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| capricious, `RunJournal` of `@capricious/run`, `packages/run/src/run-journal.ts`, which the run stage of `@capricious/stages` opens (`packages/stages/src/run-stage.ts`; `@capricious/cli`'s until capricious 3191bc0)                                                                                                                          | One journal for each run of a system, at `<outDir>/.journal/<collection>/<split>/<system>.<key>.jsonl`, whose key is the first 12 hex digits of the stage's fingerprint. Each process appends a `segment` line before its first query and an `answer` line for each answered query, and the stage removes the journal after the run file and the speed record are written (capricious b9cf457, ADR 0009).                                                                                                                                                                                                                                                     | #8429  |
| capricious, `JudgmentsJournal` of `@capricious/assessor`, `packages/assessor/src/judging/judgments-journal.ts`, which the `judge` and `judge-check` stages of `@capricious/stages` open (`packages/stages/src/judge-stage.ts`), and which the `confirm` stage settles for the judge of its held-out split before it scores (capricious fa6aa79) | One journal for each judge, at `<outDir>/.journal/<collection>/<split>/judgments/<judge>.jsonl`, or `judge-checks/<judge>.jsonl` for a check. The path has no key of the work: the replies were paid for, so those of a changed judge are kept, and the request in each line says whether its grade still holds. The first reply appends a `judging` line before its own `graded` or `failed` line, and each reply is in the file before the next one is asked for. The stage removes the journal after the judgments files are written. For a damaged line it says to repair or delete that line, never the file (capricious 3211dea and 763e727, ADR 0018). | #10293 |
| meddit, `apps/backend/evals/evidence-search/src/build/record-depths.ts` (coming)                                                                                                                                                                                                                                                                | Replaces its hand-written `--partial` file: a `readFile` that ignores `ENOENT`, a parse of each line, and an `appendFile` of each recorded search.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | #8429  |
| meddit, `apps/backend/evals/evidence-search/src/build/record-cost-cuts.ts` (coming)                                                                                                                                                                                                                                                             | Replaces its copy of the same `--partial` file.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | #8429  |

## The same concepts in other systems

| Concept                                         | Other systems                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A record of each item as it finishes            | inspect_ai 0.3.297: the eval log records each sample as it finishes, and `eval_retry` reuses each sample with no error and runs the rest (`src/inspect_ai/_eval/eval.py:1711-1760`, `_eval/task/log.py:206-208`). Arize Phoenix client 5.0.0: `resume_experiment` runs only the incomplete runs (`client/resources/experiments/__init__.py:1230-1389`). |
| Rerun only what failed or is missing            | inspect_ai `eval_retry`, Phoenix `incomplete-runs` (missing or failed). promptfoo 0.128.0 `--resume` counts an error as done, and `--retry-errors` runs it again (`src/evaluator/engine.ts:1804-1856`).                                                                                                                                                 |
| A torn end is dropped, a bad middle is an error | Redis 8.0.0: `aof-load-truncated yes` loads an append-only file that ends part way and truncates it, but "if the AOF file will be found to be corrupted in the middle the server will still exit with an error" (`redis.conf:1508-1530`, `src/aof.c:1687-1691`).                                                                                        |
| No fsync for progress                           | inspect_ai skips fsync for the snapshots of a running log and fsyncs only the final write (`src/inspect_ai/log/_recorders/file.py:47-52`), and runs its sample buffer with `PRAGMA synchronous=OFF` (`log/_recorders/buffer/database.py:1402-1405`).                                                                                                    |
| One write for all who wait                      | PostgreSQL 18, group commit: a commit waits until its record is flushed, and the one that holds the lock flushes the records of the others too (`src/backend/access/transam/xlog.c:2858-2916`, `REL_18_STABLE`).                                                                                                                                        |
| One JSON value per line                         | Go `encoding/json`: `Encoder.Encode` writes the value "followed by a newline character". .NET 9: `JsonSerializer.DeserializeAsyncEnumerable` with `topLevelValues: true` reads a stream of values.                                                                                                                                                      |
| Identity in the key                             | `@zukhruf/checkpoint` [ADR 0003](../checkpoint/docs/adr/0003-a-checkpoint-belongs-to-a-consumer-group-a-stream-and-a-partition-and-an-input-with-a-new-identity-has-a-new-checkpoint.md): the identity of the input is in the key, with no binding check.                                                                                               |

## Why not an npm package

Searched on 2026-12-15: `jsonl append`, `append-only log jsonl`, `write-ahead log`, `journal resume`, and the `@stdlib` scope with `jsonl`.

| Package               | Release, downloads a week | Why it does not fit                                                                                                                                                                                                                    |
| --------------------- | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@alcalzone/jsonl-db` | 4.0.4, 49,187             | A key-value database with a lock file and compaction. A line that is not JSON fails the open, also a torn last line, or `ignoreReadErrors` skips every bad line, also one in the middle (`src/lib/db.ts:447-476`). It parses no entry. |
| `write-ahead-log`     | 0.1.4, 50                 | Five dependencies, `protobufjs` among them; last release 2024-03-08.                                                                                                                                                                   |
| `process-wal`         | 1.5.1, 108                | Its description: "A zero-dependency write-ahead log for Node.js process-restart durability". Few users; its source was not read.                                                                                                       |

Node's own `fs.promises` `open`, `readFile` and `rm` do each step. The package is the rules around them: the torn last line, the line number of a bad line, the order of the calls, the cut before each write, and the one write for all the appends that wait.

## API

```ts
export class Journal<Entry> {
  readonly path: string;
  constructor(path: string, parse: (value: unknown) => Entry);
  read(): Promise<Entry[]>;
  append(entry: Entry): Promise<void>;
  remove(): Promise<void>;
}

export class CorruptJournalError extends Error {
  readonly name: 'CorruptJournalError'; // operational
  readonly path: string;
  /** From 1. */
  readonly line: number;
  constructor(path: string, line: number, options: { cause: unknown });
}
```

## Documentation

- [ADR 0001](./docs/adr/0001-a-journal-is-an-append-only-json-lines-file-that-drops-a-torn-last-line-and-refuses-any-other-bad-line.md): a journal is an append-only JSON Lines file that drops a torn last line and refuses any other bad line (superseded in part by ADR 0004).
- [ADR 0002](./docs/adr/0002-the-host-puts-the-identity-of-the-work-in-the-path-and-the-journal-checks-no-binding.md): the host puts the identity of the work in the path, and the journal checks no binding.
- [ADR 0003](./docs/adr/0003-an-append-does-not-call-fsync.md): an append does not call fsync (superseded in part by ADR 0004).
- [ADR 0004](./docs/adr/0004-appends-that-wait-for-the-file-go-into-it-in-one-write.md): appends that wait for the file go into it in one write.
- [Code copied in this package](./docs/copied-code.md): the write of one value as one JSON line, which three other packages also have.
