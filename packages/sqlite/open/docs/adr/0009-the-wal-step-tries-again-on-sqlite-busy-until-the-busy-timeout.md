# The WAL step tries again on SQLITE_BUSY until the busy timeout

Superseded in part on 2026-11-30 (#6460) for how the busy timeout bounds the step. The pragma now runs with no busy handler, and on SQLITE_BUSY, BEGIN EXCLUSIVE waits for every lock it lacked, from no lock. The step splits the busy timeout into these waits, half of what is left each, with no clock: a BEGIN EXCLUSIVE that fails has slept its whole wait (`main.c:1775-1779`, `btree.c:3770-3771`), and one that succeeds has slept at most its wait. So the sleeps of the step add up to at most the timeout, and to all of it while another connection keeps its lock; `timeout: 0` fails at once; and the caller's busy timeout comes back after the step. Before this, each try had the whole timeout: a reader that held a read transaction on a file in the rollback journal made the step try again until the reader ended, and with `timeout: 0` the step spun at full CPU.

Status: Accepted 2026-11-28 (backlog #6417).

Decision-makers: the zukhruf session mutex-91, from the evidence below, with Ezz's go to fix it in this package ("if there is nothing clear then you just fix it if it's a problem", 2026-11-28).

The store of `@zukhruf/pool` opens one new file from up to four threads at once. Some of those opens failed with `database is locked` in the WAL step of `WriteAheadLog` (`PRAGMA journal_mode = WAL`), although each connection had a busy timeout of 5000 ms ([ADR 0005](./0005-one-map-of-failures-and-a-busy-timeout-of-5-seconds.md)). The failures came in under a millisecond, so SQLite never called its busy handler.

The cause is a rule of SQLite (3.54.1):

- On a file in the rollback journal, the WAL step writes the version bytes of the header. `sqlite3BtreeSetVersion` first opens a read transaction to read them, and then asks for the write transaction (`btree.c:11572-11590`).
- The write transaction needs the RESERVED lock. The pager asks for it once, with no busy handler (`pager.c:6014-6018`).
- `sqlite3BtreeBeginTrans` calls the busy handler only when the connection had no transaction before the call (`btree.c:3770-3771`, `pBt->inTransaction==TRANS_NONE`). Here the connection already holds the read transaction.
- SQLite says why: a connection that holds a read lock and waits for the write lock can deadlock with a connection that holds the write lock and waits for the read locks to go. "SQLite returns SQLITE_BUSY for the first process, hoping that this will induce the first process to release its read lock and allow the second process to proceed" (`sqlite3_busy_handler`, `sqlite.h.in:3036-3050`).

So while another owner holds the write lock of the new file, in its own WAL step, the WAL step of the next owner fails at once. A forced interleaving proves it every time: a second program holds `BEGIN IMMEDIATE` on a new file for 1 s, and `open(path)` fails in 0 to 1 ms with error 5. A plain `CREATE TABLE` on a connection with the same busy timeout waits the second out (1.05 to 1.09 s), because it asks for the write lock with no transaction open.

The change into WAL cannot run inside a transaction: SQLite refuses it with "cannot change into wal mode from within a transaction" (`vdbe.c:8276-8281`, `OP_JournalMode`). `BEGIN IMMEDIATE` around the step is not possible.

The leaders set the busy timeout and then run the WAL statement once, with no second try: Rails (`sqlite3_adapter.rb:985-1002` `configure_connection`: `busy_handler_timeout` at line 989, then the pragmas, with `journal_mode: :wal` in `DEFAULT_PRAGMAS` at line 151), the sqlite3 gem that it uses (`busy_handler_timeout=` is a busy handler, which SQLite does not call here), mattn/go-sqlite3 (`sqlite3.go`: `PRAGMA busy_timeout` at line 1850, `PRAGMA journal_mode` at line 2051), sqlx (`options/connect.rs:32-39`: one batch of pragmas after `sqlite3_busy_timeout` in `connection/establish.rs:186`), and ncruces/go-sqlite3 (`driver.go`: a busy timeout of one minute before the `_pragma` statements). Django sets no journal; the `init_command` of its user runs once (`django/db/backends/sqlite3/base.py:197-220`). None of them tries the step again, so by the rule above each can meet this race on two first opens of one file. This was read in their source, not run.

## Decision

When the WAL step fails with `SQLITE_BUSY`, `WriteAheadLog` waits for the write lock with `BEGIN IMMEDIATE`, lets it go with `ROLLBACK`, and tries the step again. This is what SQLite asks of the caller: the failed statement ends its read transaction, so the other owner can finish. `BEGIN IMMEDIATE` then asks for the write lock while the connection holds no lock, so SQLite calls its busy handler (`btree.c:3770-3771`), and the next try finds the file in WAL or takes the write lock itself.

- The wait is SQLite's own busy handler, with the busy timeout of the connection, so the `timeout` option of `open` sets it. With `timeout: 0` the step fails at once, as a lock of another connection does. After the timeout, `BEGIN IMMEDIATE` throws SQLite's `SQLITE_BUSY`.
- Any other error fails at once.
- The page size comes just before the WAL step, as [ADR 0004](./0004-the-journal-is-a-strategy.md) says. A failed try keeps it: the page size is a setting of the connection until a write fixes it.
- `PersistentWriteAheadLog` runs the same step.

## Considered Options

- **Wait for the write lock with `BEGIN IMMEDIATE` and `ROLLBACK`, then try the WAL step again.** This option was selected.
- **Try again in a loop of our own, with the delays of `sqliteDefaultBusyCallback` (`main.c:1758-1759`) on `Atomics.wait` and a deadline from `performance.now()`.** It copies the busy handler that SQLite already runs, reads the busy timeout back with `PRAGMA busy_timeout`, and reads the clock in library code. It was the first build of this change, and it was replaced.
- **`BEGIN IMMEDIATE` around the WAL step.** SQLite refuses a change into WAL inside a transaction.
- **One opener at a time, under a lock of the file system.** The write lock of SQLite is already that lock. A second lock adds a file next to each database, and a lock with its own timeout, to get what one more try gives.
- **Do as the leaders do.** They keep the race, and a host such as pool fails on its first open.
- **Retry in each host.** Each owner of a new file has the race, so each host would need its own copy of the loop.

## Consequences

- Two or more owners that open one new file at once all get a write-ahead log. An open waits for the lock as long as the busy timeout says, also in the WAL step.
- The wait blocks the thread, as each wait of `node:sqlite` for a lock does (ADR 0005).
- After the timeout, the error is SQLite's `SQLITE_BUSY`, as before.
- Only the first opens of a new file, or of a file in the rollback journal, can meet the race. The journal mode is kept in the file, so a later open of a WAL file does not write its header.

## Confirmation

- Red, then green: the tests "an owner of a new file waits out the write lock of another owner, and gets a write-ahead log with its page size" and "with timeout N: an owner of a new file fails with SQLITE_BUSY once the timeout has passed" in `src/open.test.ts`, for `WriteAheadLog` and `PersistentWriteAheadLog`. Before the change, 4 of the 6 failed: `database is locked` at once, and a wait of under 1 ms with `timeout: 300`.
- Mutations, run in memory: no second try, the page size after the WAL step or none, the second try without `BEGIN IMMEDIATE` (a loop that ignores the timeout), and a `SQLITE_BUSY` of `BEGIN IMMEDIATE` that is swallowed are each caught. That another error is thrown at once has no test: an error that the WAL step gives and `BEGIN IMMEDIATE` does not give could not be made, and for the others the second try throws the same error.
- #6460, red, then green: "with timeout N: an owner fails with SQLITE_BUSY once the timeout has passed, while another program keeps reading the database in a rollback journal", for both journals and timeouts 0 and 300. Before the change, all 4 timed out: the open never settled while the reader held, and with `timeout: 0` the owner ran at 100 % CPU. Mutations, run in memory: no end of the budget, a wait of 0 ms in place of its share, no restore of the caller's busy timeout, and no `ROLLBACK` after a won `BEGIN EXCLUSIVE` are each caught. A budget of ten times the timeout survives: the test asserts only that the open waited at least the timeout, because an upper bound on real time fails under a loaded machine.
- Sources: SQLite 3.54.1 `src/btree.c:3770-3771`, `src/btree.c:11572-11590`, `src/pager.c:6014-6018`, `src/sqlite.h.in:3036-3050`, `src/vdbe.c:8276-8281`; Rails main `activerecord/lib/active_record/connection_adapters/sqlite3_adapter.rb:149-156`, `:985-1002`; sqlite3-ruby `lib/sqlite3/database.rb:685-698`; mattn/go-sqlite3 `sqlite3.go:1850`, `sqlite3.go:2050-2051`; sqlx `sqlx-sqlite/src/options/connect.rs:32-39`, `sqlx-sqlite/src/connection/establish.rs:186`; ncruces/go-sqlite3 `driver/driver.go:81`; Django `django/db/backends/sqlite3/base.py:197-220`.
