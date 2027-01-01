# @zukhruf/sqlite-open

Programs keep their data in SQLite databases. One program, the owner, writes a database. Other programs read it, sometimes while the owner runs. Each program opens its connection with `new DatabaseSync` of `node:sqlite`, and then does the same setup again: it selects the journal, sets how long to wait for the lock of another connection, and finds which errors mean "the file is missing, or the system denies access". This package does that setup in one function, `open`.

Some readers cannot write the folder of the database, for example an agent that runs `sqlite3 -readonly` in a sandbox. In a write-ahead log, such a reader cannot open the database after the owner closes it, because SQLite deletes the `-wal` and `-shm` files at the last close, and the reader cannot make them again. Persistent WAL keeps the two files. `node:sqlite` has no API to turn it on, so this package loads a small native library that does it.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

This project is an experiment. It uses `node:sqlite`, one native library for persistent WAL, and `@zukhruf/errors`, which cuts a text that is too long to be a path in the message of an error.

```sh
npm install @zukhruf/sqlite-open
```

```ts
import { existsSync } from 'node:fs';
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  PersistentWriteAheadLog,
  UnavailableError,
  open,
} from '@zukhruf/sqlite-open';

await using scratch = await mkdtempDisposable(join(tmpdir(), 'open-'));
const path = join(scratch.path, 'notes.sqlite');

{
  // The owner writes the database, and then closes it.
  using owner = open(path, { journal: new PersistentWriteAheadLog() });
  owner.exec(`CREATE TABLE notes (title TEXT);
    INSERT INTO notes VALUES ('first')`);
}

// The -shm file stays, so a reader that cannot write the folder can open the database.
console.log(existsSync(`${path}-shm`));

using reader = open(path, { readOnly: true });
console.log(reader.prepare('SELECT title FROM notes').all());
console.log(reader.prepare('PRAGMA journal_mode').get());

try {
  open(join(scratch.path, 'missing', 'notes.sqlite'), { readOnly: true });
} catch (error) {
  console.log(error instanceof UnavailableError);
}
```

Output:

```
true
[ [Object: null prototype] { title: 'first' } ]
[Object: null prototype] { journal_mode: 'wal' }
true
```

## The rules

- `open(path, options)` takes the options of `new DatabaseSync` of `node:sqlite`, except `open`, and gives a `DatabaseSync`. The caller owns the connection, and closes it.
- `readOnly: true` opens a reader. The package does no other step. A reader never writes to the database, and never changes its journal.
- Without `readOnly`, `open` opens the connection of an owner, and the `journal` option sets the journal. The default is `WriteAheadLog`. A reader cannot have a `journal` option. TypeScript refuses it.
- A database in memory (`:memory:`, `''`, or a `file::memory:` URI) has no file, so it gets no journal.
- The busy timeout is 5000 milliseconds, unless the caller gives `timeout`. With `timeout: 0`, a lock of another connection fails at once with `SQLITE_BUSY` (5). The WAL step of a new file waits for the busy timeout too, where SQLite itself gives `SQLITE_BUSY` at once ([ADR 0009](./docs/adr/0009-the-wal-step-tries-again-on-sqlite-busy-until-the-busy-timeout.md)).
- The owner of a file opens with extension loading on, so that a journal can load the native library. After the journal step, extension loading is as the caller asked with `allowExtension`. The default is off. A database in memory (`:memory:`, `''`, a `file::memory:` or `mode=memory` URI) has no journal, so it opens with extension loading only when the caller asks. So `:memory:` opens under the permission model of Node (`--permission`), which refuses extension loading. Node decides the other names there: `''` is a temporary file, which needs `--allow-fs-write`, and Node refuses each `file:` URI and each `URL`.
- When the open or the journal step fails, `open` closes the connection and throws. An unavailable file throws `UnavailableError`: a `MissingError` when the file or a folder on its path is not there, a `DeniedError` when the system denies access. All other failures throw the error of SQLite.
- The package throws its own `UnavailableError`. A host that needs its own error translates the error of the package at its boundary, and keeps the error of the package as `cause`.

`open` replaces `new DatabaseSync` at the call site, with three differences:

- It has no `open` option. `open` always opens the connection, because the journal step needs an open file.
- The busy timeout is 5000 milliseconds when the caller gives no `timeout`. `node:sqlite` uses 0.
- An owner of a file opens with extension loading on for the journal step. After that step, extension loading is as the caller asked. An owner of a database in memory has no journal step.

## Journals

Each journal is a strategy object: the caller gives an instance, for example `open(path, { journal: new RollbackJournal() })`. A new journal is a class that implements `Journal`, with one method: `apply(database)`.

| Journal                   | What it does                                                                                                                                                        | Use it for                                                                                                    |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `WriteAheadLog` (default) | `PRAGMA journal_mode = WAL`, `PRAGMA journal_size_limit = 67108864` (64 MiB) and `PRAGMA synchronous = NORMAL`. SQLite deletes `-wal` and `-shm` at the last close. | An owner whose readers can write the folder.                                                                  |
| `PersistentWriteAheadLog` | The same steps, after the native library turns on persistent WAL. `-wal` and `-shm` stay after the last close.                                                      | An owner whose readers cannot write the folder, for example agents that run `sqlite3 -readonly` in a sandbox. |
| `RollbackJournal`         | `PRAGMA journal_mode = DELETE`. The first access rolls back a hot journal.                                                                                          | A file that the owner builds and then renames or deletes. A copy that must lose a hot journal.                |
| `UnchangedJournal`        | Nothing.                                                                                                                                                            | An owner that sets its own journal, for example a lock file whose `PRAGMA` must wait for the lock.            |

The size limit keeps a write-ahead log small after a large commit. Without it, the `-wal` file of a 20 MB commit stays 20 MB.

The connection that closes last decides what stays on the disk. An owner with `PersistentWriteAheadLog` leaves a `-wal` file of 0 bytes, whatever the size of its commits, because SQLite empties a persistent `-wal` file at the last close when a size limit is set. An owner with `WriteAheadLog` deletes `-wal` and `-shm`, also when another owner of the file has `PersistentWriteAheadLog`. A reader leaves both files as they are. An owner that ends without a close leaves them as they are too. The `-wal` file then keeps its size until an owner is the last to close.

`WriteAheadLog` and `PersistentWriteAheadLog` take an optional page size, for example `new WriteAheadLog({ pageSize: 32768 })`. SQLite sets the page size of a file only before its first write, and never in a write-ahead log. The write-ahead log step is that first write, so the journal sets the page size just before it. An existing file keeps its own page size.

A write-ahead log syncs the `-wal` file to the disk before each WAL checkpoint, not at each commit (ADR 0007). A crash of the program loses no commit. A power loss or a crash of the operating system can roll back the commits after the last WAL checkpoint. The database file stays consistent. An owner whose commits must survive a power loss gives `synchronous: 'full'`, for example `new WriteAheadLog({ synchronous: 'full' })`. SQLite then syncs at each commit. On Linux, a commit of one row is about 12 times slower with `'full'`. On macOS that sync is a plain `fsync()`, which leaves the commit in the drive's own cache; SQLite's `PRAGMA fullfsync` also empties that cache.

## Errors

| Error               | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `UnavailableError`  | The file is missing, or the system denies access to it: `SQLITE_CANTOPEN` (14) from the open, a privacy denial too, or `SQLITE_READONLY_DIRECTORY` (1544) from the journal step, when the folder denies the write of the journal. `path` is the path. `cause` is the error of SQLite. It is one of the two classes below when the system says which case it is. A case that the system does not decide is a plain `UnavailableError`, for example a file that SQLite cannot open but the file system can. `UnavailableError.from(path, error)` also accepts `ENOENT`, `ENOTDIR`, `EACCES` and `EPERM` from the file system. |
| `MissingError`      | An `UnavailableError`: the file, or a folder on its path, is not there. For `SQLITE_CANTOPEN` (14), a read-only open of the file system gave `ENOENT` or `ENOTDIR`. The caller can check the path, or make the database.                                                                                                                                                                                                                                                                                                                                                                                                    |
| `DeniedError`       | An `UnavailableError`: the system denies this process access to the file, or to a folder on its path. For `SQLITE_CANTOPEN` (14), a read-only open of the file system gave `EACCES` or `EPERM`. `SQLITE_READONLY_DIRECTORY` (1544) is always a `DeniedError`. The caller can give the process access.                                                                                                                                                                                                                                                                                                                       |
| `Error`             | `PersistentWriteAheadLog` runs on a platform that has no native library. The message names the platform, and the platforms that have one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `Error`             | SQLite did not change the journal to a write-ahead log. The message gives the journal that SQLite kept.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| The error of SQLite | All other failures, for example a file that is not a database.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

The message of an `UnavailableError`, a `MissingError` or a `DeniedError` quotes the path whole, as the errors of `node:fs` do. A text of more than 32,767 characters is longer than the path of any file. The message keeps its first 128 characters, and `...` after the closing quote says that it is cut ([ADR 0007 of `@zukhruf/errors`](../../errors/docs/adr/0007-an-error-names-a-callers-text-by-quote-which-keeps-its-first-128-characters.md)). `path` always holds the whole text.

### Result codes

`sqliteResultCode(error)` reads the result code of an error that `node:sqlite` threw, in the two parts that go-sqlite3 names: `code` is the primary code, the same for each variant, and `extendedCode` names the variant. It is `undefined` for any other value. `node:sqlite` puts only the extended code on the error's `errcode`, and Node names none of the codes, so this package exports the ones that zukhruf and its hosts read, by their names in [SQLite](https://www.sqlite.org/rescode.html): `SQLITE_ERROR`, `SQLITE_BUSY`, `SQLITE_READONLY`, `SQLITE_CANTOPEN`, `SQLITE_NOTADB`, `SQLITE_CONSTRAINT`, `SQLITE_CONSTRAINT_CHECK`, `SQLITE_CONSTRAINT_DATATYPE`, `SQLITE_CONSTRAINT_FOREIGNKEY`, `SQLITE_CONSTRAINT_NOTNULL`, `SQLITE_CONSTRAINT_TRIGGER`, `SQLITE_CONSTRAINT_UNIQUE`, `SQLITE_MISMATCH` and `SQLITE_READONLY_DIRECTORY`.

```ts
import {
  SQLITE_BUSY,
  SQLITE_CONSTRAINT_NOTNULL,
  sqliteResultCode,
} from '@zukhruf/sqlite-open';

sqliteResultCode(error)?.code === SQLITE_BUSY; // each BUSY variant
sqliteResultCode(error)?.extendedCode === SQLITE_CONSTRAINT_NOTNULL; // this variant only
```

## Platforms

The native library is in `lib/<platform>-<arch>/` of the package, for `darwin-arm64`, `darwin-x64`, `linux-arm64`, `linux-x64` (glibc and musl), `win32-x64` and `win32-arm64`. Only `PersistentWriteAheadLog` loads it, at its first open.

A bundler that bundles this package does not copy the `lib` folder. A bundle that uses `PersistentWriteAheadLog` keeps `@zukhruf/sqlite-open` external, and ships it and its dependency `@zukhruf/errors` in `node_modules`. An Electron app also unpacks `lib` from its `asar` archive.

## Why not a package from npm

| Candidate                | Why it does not do the job                                                                     |
| ------------------------ | ---------------------------------------------------------------------------------------------- |
| `node:sqlite`            | It has no file control, so it cannot turn on persistent WAL. Its busy timeout is 0 by default. |
| `better-sqlite3`         | It has no file control. Issues #1029 and #1101 ask for persistent WAL. They are open.          |
| `@photostructure/sqlite` | A copy of the `node:sqlite` API. It has no file control.                                       |
| `libsql`                 | The `better-sqlite3` API. It has no file control.                                              |
| Bun's `bun:sqlite`       | `db.fileControl(SQLITE_FCNTL_PERSIST_WAL, 1)` turns it on, but only in Bun.                    |

## The same concepts in other systems

| System                | What it does                                                                                                                            |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Lix (a fork of Nix)   | `LocalStore::openDB` turns on persistent WAL after it sets WAL, so users without write permission can read the store (NixOS/nix#10300). |
| Apple's system SQLite | It keeps persistent WAL by default. Its `sqlite3` leaves `-wal` and `-shm` after it closes.                                             |
| `better-sqlite3`      | Its busy timeout is 5000 milliseconds by default.                                                                                       |
| Python `sqlite3`      | `sqlite3.connect(path, timeout=5.0)`: its busy timeout is 5 seconds by default.                                                         |
| Rails 8               | A SQLite database gets a write-ahead log, `journal_size_limit = 67108864` and `synchronous = NORMAL` by default.                        |
| `sqlite3 -readonly`   | It opens a reader. A missing file fails with "unable to open database file", the text of CANTOPEN.                                      |

## API

```ts
// The path of a database, as new DatabaseSync of node:sqlite takes it.
type DatabasePath = ConstructorParameters<typeof DatabaseSync>[0];

// The options of new DatabaseSync of node:sqlite, without open and readOnly.
type ConnectionOptions = Omit<DatabaseSyncOptions, 'open' | 'readOnly'>;

// A reader: a read-only connection that never changes the database.
type ReaderOptions = ConnectionOptions & {
  readonly readOnly: true;
  readonly journal?: never;
};

// The connection of the owner, which writes the database and sets its journal.
type OwnerOptions = ConnectionOptions & {
  readonly readOnly?: false;
  readonly journal?: Journal; // default: new WriteAheadLog()
};

// A reader with readOnly: true, else an owner. The busy timeout is 5000
// milliseconds unless the caller gives timeout.
function open(
  path: DatabasePath,
  options?: ReaderOptions | OwnerOptions,
): DatabaseSync;

interface Journal {
  apply(database: DatabaseSync): void;
}

// A page size that SQLite accepts: a power of two from 512 to 65536.
type PageSize = 512 | 1024 | 2048 | 4096 | 8192 | 16384 | 32768 | 65536;

// When SQLite syncs the -wal file to the disk: 'normal' before each WAL
// checkpoint, 'full' at each commit.
type Synchronous = 'normal' | 'full';

interface WriteAheadLogOptions {
  readonly pageSize?: PageSize; // default: the page size of SQLite
  readonly synchronous?: Synchronous; // default: 'normal'
}

class WriteAheadLog implements Journal {
  constructor(options?: WriteAheadLogOptions);
  apply(database: DatabaseSync): void;
}

class PersistentWriteAheadLog implements Journal {
  constructor(options?: WriteAheadLogOptions);
  apply(database: DatabaseSync): void;
}

class RollbackJournal implements Journal {
  apply(database: DatabaseSync): void;
}

class UnchangedJournal implements Journal {
  apply(): void;
}

class UnavailableError extends Error {
  readonly path: string;
  constructor(path: string, cause: unknown);
  // A MissingError or a DeniedError when the error says which, else undefined
  // for an error that does not mean a missing or denied file.
  static from(path: string, error: unknown): UnavailableError | undefined;
}
class MissingError extends UnavailableError {}
class DeniedError extends UnavailableError {}

// The result code of a SQLite error in its two parts: code is the primary
// code, the same for each variant, and extendedCode names the variant.
interface SqliteResultCode {
  readonly code: number;
  readonly extendedCode: number;
}
// undefined for a value that node:sqlite did not throw.
function sqliteResultCode(error: unknown): SqliteResultCode | undefined;

const SQLITE_ERROR = 1;
const SQLITE_BUSY = 5;
const SQLITE_READONLY = 8;
const SQLITE_CANTOPEN = 14;
const SQLITE_CONSTRAINT = 19;
const SQLITE_MISMATCH = 20;
const SQLITE_NOTADB = 26;
const SQLITE_CONSTRAINT_CHECK = 275;
const SQLITE_CONSTRAINT_FOREIGNKEY = 787;
const SQLITE_CONSTRAINT_NOTNULL = 1299;
const SQLITE_READONLY_DIRECTORY = 1544;
const SQLITE_CONSTRAINT_TRIGGER = 1811;
const SQLITE_CONSTRAINT_UNIQUE = 2067;
const SQLITE_CONSTRAINT_DATATYPE = 3091;
```

## Documentation

**Recipes**

1. [Read the database of another program, and translate an unavailable file at your boundary](./docs/recipes/read-the-database-of-another-program.md)
2. [Build a database file, then move it into place](./docs/recipes/build-a-database-file-then-move-it-into-place.md)

**Decisions**

- [0001 One package opens the reader and owns UnavailableError](./docs/adr/0001-one-package-opens-the-reader-and-owns-unavailable-error.md)
- [0002 One open for readers and owners](./docs/adr/0002-one-open-for-readers-and-owners.md)
- [0003 Persistent WAL through a native library](./docs/adr/0003-persistent-wal-through-a-native-library.md)
- [0004 The journal is a strategy](./docs/adr/0004-the-journal-is-a-strategy.md)
- [0005 One map of failures and a busy timeout of 5 seconds](./docs/adr/0005-one-map-of-failures-and-a-busy-timeout-of-5-seconds.md)
- [0006 Zig builds every native library in one Linux job](./docs/adr/0006-zig-builds-every-native-library-in-one-linux-job.md)
- [0007 A write-ahead log syncs at checkpoints](./docs/adr/0007-a-write-ahead-log-syncs-at-checkpoints.md)
- [0008 A missing file and a denied file are two classes](./docs/adr/0008-a-missing-file-and-a-denied-file-are-two-classes.md)
- [0009 The WAL step tries again on SQLITE_BUSY until the busy timeout](./docs/adr/0009-the-wal-step-tries-again-on-sqlite-busy-until-the-busy-timeout.md)
- [0010 Two builds of one persist_wal.c give the same bytes](./docs/adr/0010-two-builds-of-one-persist-wal-c-give-the-same-bytes.md)

## Development

This package is part of the [zukhruf](../../../README.md) workspace. Run the commands from the workspace root. The `native` target needs `zig` 0.17.1. Two builds of one `persist_wal.c` with one zig give the same bytes, so a release with an unchanged C source ships the same libraries.

```sh
npm install
npx nx run sqlite-open:test        # builds the native libraries and dist, then runs the tests in src/
npx nx run sqlite-open:typecheck   # formats, lints, then type checks
npx nx run sqlite-open:build       # builds lib/ with zig, then compiles src/ to dist/
```

```
src/
  index.ts                          the exports
  open.ts                           open
  journal.ts                        the Journal interface
  write-ahead-log.ts                WriteAheadLog
  persistent-write-ahead-log.ts     PersistentWriteAheadLog
  rollback-journal.ts               RollbackJournal
  unchanged-journal.ts              UnchangedJournal
  unavailable-error.ts              UnavailableError, MissingError, DeniedError
  result-code.ts                    sqliteResultCode and the SQLITE_ result codes
  open.test.ts                      the tests, on real SQLite files and processes
  result-code.test.ts               the tests of sqliteResultCode, on real SQLite errors
  testing/
    scratch-directory.ts            scratchDirectory, a temporary folder for each test
  native/
    persist_wal.c                   the native library
    sqlite3.h, sqlite3ext.h         the SQLite 3.54.0 headers
    build.ts                        builds lib/ for each platform with zig
lib/                                built by the native target, not in git
```
