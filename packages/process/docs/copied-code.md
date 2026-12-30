# Code copied in this package

The Rule of Three counts places, not packages. Code that a second place needs is copied, and it is extracted only when a third place needs it. While copies exist, a fix in one copy goes into each copy, and the commit names each place.

## In two places

**A Perl program that reaps all its children (tests).**

- Places: `REAPS_ALL_ITS_CHILDREN` of `src/run.test.ts` and of `src/start.test.ts`.
- Same: the program forks a child that exits at once, then calls `wait()` until it finds no child, and exits with 0.
- A third place moves it into `src/testing/`.

**A child that writes one line for each ask, and the block that waits for that line (tests).**

- Places: `writeOnce` and its child in the chatter tests of `src/coprocess.test.ts` and in the stop test of `src/start.test.ts`.
- Same: the test appends one byte to a file of asks, the child writes one line for each byte, and `blockUntil` of `src/testing/processes.ts` waits until the file of writes has that many lines. A child that writes without an ask fills its pipe while the test is busy and then waits for the test at its write, which hung a run.
- A third place moves it into `src/testing/`.

**A Node.js program that ignores SIGTERM, with a child that ignores it too (tests).**

- Places: `ignoresTermWithChild` of `src/start.test.ts` and of `src/ref.test.ts`.
- Same: only a SIGKILL to the group ends both, and the program writes both pids to a file.
- Differs: the one of `src/ref.test.ts` waits for a message of its child, so both ignore SIGTERM before it prints `up`.
- A third place moves it into `src/testing/`.

**A Node.js program that fills its stdout at each message on stdin, and the loop that asks it until a round adds nothing (tests) (#11064).**

- Source: the test "a 'stream' stdout that nobody reads gives, after a stop, every byte that the process had handed over" of `src/ref.test.ts`.
- Copy: the test "exited gives the end when the program has exited and the caller has left its 'stream' stdout unread; ended gives it once the caller has read it" of `src/start.test.ts`.
- Same: at each message the program writes to its non-blocking stdout until `EAGAIN`, and says on stderr how many bytes it has handed over. A round that adds none shows that the package reads no more and that the pipe is full, whatever size the system gives it.
- Differs: the source writes numbered lines and runs until the stop. The copy writes `x` bytes and exits with 3 when its stdin ends.
- A third place moves it into `src/testing/`.

**The search of the process list for the processes whose command line holds a marker (tests) (#11072).**

- Source: the test "the arguments of a started program are in one process of the process list, the program, so a search by command line finds it once" of `src/start.test.ts`.
- Copy: `listed` and `holding` of `src/keeper.test.ts`.
- Same: `ps -A` shows the pid and the command line of every process, and the search gives the pids of the lines that hold the marker.
- Differs: `listed` also reads the parent, the group and the state of each process, which other tests of `src/keeper.test.ts` need. The source looks for the marker in the whole line, `holding` only in the command.
- A third place moves it into `src/testing/`.

**The text of an end in an error message.**

- Places: the constructor of `ProcessEndedError` in `src/process-ended-error.ts` and that of `ExitError` in `src/exit-error.ts`.
- Same: `exit code N` for an exit code, the name of the signal for a signal.
- A third place moves it into `src/end.ts`, beside `End`.

**The stderr text in an error message, without its final line end (#10775, #10834).**

- Source: the constructor of `ExitError` in `src/exit-error.ts` (#10775).
- Copy: the constructor of `ProcessEndedError` in `src/process-ended-error.ts` (#10834).
- Same: one final `\n` or `\r\n` is cut from the stderr text of the message, and an empty text adds nothing to it. The `stderr` field keeps the text as the process wrote it.
- Differs: the template around the text. `ProcessEndedError` also names the wait, `before it was ready`.
- A fix in one goes into the other, and the commit names both files. Extraction waits for a third place (backlog #10838).

**The codes of a missing file (#10281).**

- Places: `isMissingFileError` in `packages/fs/src/errno.ts`, the source; copied into the test of `code` for `kind: 'missing'` in `src/file.ts`.
- Same: `ENOENT` and `ENOTDIR` say that no file is at the path ([its ADR 0020](../../fs/docs/adr/0020-one-predicate-says-that-no-file-is-at-a-path.md)).
- Differs: the copy compares the code that `errorCode` read once, because the next test asks the same code about `EACCES`. The source takes the error.
- Why it stays: `@zukhruf/process` has `@zukhruf/fs` only as a dev dependency, which its published code cannot import. A dependency would also bring `@zukhruf/sqlite-open`, for one test of two codes.
- A change to the codes of the source goes into the copy, and the commit names both files.

## Extracted

- **The start of a process under the keeper** (backlog #6166). Its third place was `NodeCommand`. `spawnTarget` of `src/launch.ts`, and `spawnUnderKeeper`, which it calls on macOS and Linux, hold what the copies shared: the environment without its `undefined` values, the folder, the file found before the start or a `StartError` that names the command, the `sleep` found on this process's `PATH` (passed by its absolute path, so a target env without `PATH` keeps its grace; else the one on the target's `PATH`, else none and no grace, never a `StartError`, #8033), and the arguments to the keeper of [ADR 0004](./adr/0004-a-started-process-ends-with-its-parent-also-when-the-parent-is-killed.md) with the variables of the caller that it holds back from the shell, started detached, and the close of the lifeline at the exit of the program. Since the keeper of 2026-11-27 (one `Keeper` for a run and a start), the execa options are the only difference and its only parameter: the stdio up to fd 3, the buffer, `input`, `ipc`. `runTarget` and `startTarget` call `spawnTarget`, and `Command` and `NodeCommand` call them.
- **The helpers that read processes and process groups (tests).** Their third place was `src/node-command.test.ts`. They are in `src/testing/processes.ts`, which `abort.test.ts`, `coprocess.test.ts`, `keeper.test.ts`, `node-command.test.ts`, `ref.test.ts`, `run.test.ts`, `start.test.ts`, `stop-kill.test.ts`, `streams.test.ts` and `windows.test.ts` import. Its `programPath` resolves a program on the test process's `PATH`, so no test names `/bin` or `/usr/bin` (NixOS has neither for `stat`, #8033).
- **The spawns of one act, heard on the `child_process` diagnostics channel (tests)** (#6308). Six tests held it: three in `src/abort.test.ts` and three in `src/start.test.ts`, each with a subscriber that recorded every spawn of the process, so with the tests of a file running at the same time (@zukhruf/nx ADR 0026) one test aborted on, asserted on and killed the spawns of another. `Spawns` of `src/testing/spawns.ts` holds the knowledge: a spawn is the act's when Node publishes it in the async context of `Spawns.run`, whose store is the `Spawns` object itself, so two tests never share a store; disposal unsubscribes and kills the group of each spawn.
- **The wait until processes are gone, with a SIGKILL to those that are not (tests)** (#10344). Five tests held it: one in `src/abort.test.ts`, one in `src/node-command.test.ts`, two in `src/start.test.ts` and one in `src/ref.test.ts`. `Processes` of `src/testing/processes.ts` holds the knowledge: built from the pids that the processes wrote, `gone()` resolves when none of them runs, and its disposal kills those that still do, as `Spawns` does for the spawns of one act.

## Copied in another package

**The spawns of one act (tests).** `src/testing/spawns.ts` (`Spawns`) and the test 'a program whose wait for ready fails is killed before the start rejects' of `packages/sqlite/notify/src/contract.test.ts` of `@zukhruf/sqlite-notify` (eb34a7d9). Same: a subscriber on the `child_process` channel acts only on a spawn that Node publishes in the async context of the act, run inside an `AsyncLocalStorage`. Differs: the notify copy makes an `AsyncLocalStorage<true>` of its own for the one test, so its store needs no other identity, and it ends each child with `child.kill('SIGKILL')` and waits for its exit instead of killing a process group. Why it stays: test helpers stay copied across packages, and no package exports a shared test module. A fix in one copy goes into the other, and the commit names both files.

**The second-copy check of a test (#10165).**

- Source: `assertCopy` in `packages/errors/src/error-scope.test.ts`.
- Copy: `assertCopy` in `src/exit-error.test.ts`.
- Same: it narrows the module of a `?copy` import to the type of the original, and refuses one whose exports have other names.
- Differs: nothing.
- A fix goes into each; the extraction is zukhruf #10254. The other copies are in `packages/fs/src/errors.test.ts`, `packages/incremental/src/errors.test.ts` and `packages/vectors/src/vector-class.test.ts`, and `packages/pool/src/errors.test.ts` has the same check in its own form. `packages/journal/src/journal.test.ts` has it in an inline form for one class, `CorruptJournalError`.

**One value as one JSON line, refused when it has no JSON text (#10702, #10752, #10890).**

- Places: `send` in `src/coprocess.ts` and `append` in `packages/journal/src/journal.ts` of `@zukhruf/journal`.
- Same: `JSON.stringify` runs before anything is written, its own error passes through, and `undefined` from it becomes a `TypeError`. Its `null` replacer keeps V8 off a fast path that ends the process for a flat text of 256 MiB or more; the two `jsonLine` below have it too (#10819), and #10889 removes it from all four when Node has the fix of V8.
- Differs: the message says "The value" here and "The entry" there. `send` throws at the call, and `append` is async, so it rejects.
- A fix in one goes into each, and the commit names the files; the extraction is zukhruf #10751. `jsonLine` in `packages/mutex/src/lock-stores/socket/json-line.ts` of `@zukhruf/mutex` and in `packages/single-flight/src/connection/json-line.ts` of `@zukhruf/single-flight` makes the same line without the check.

**A clock of `@sinonjs/fake-timers` that counts the waits that begin on it (tests) (#11069).**

- Place: `CountedClock` in `src/testing/counted-clock.ts`, a class because tests of three files use it. No copy is left.
- Its two copies were in `packages/async/src/sliding-window-rate-limiter.test.ts` and `packages/async/src/token-bucket-rate-limiter.test.ts`. They are gone since #11082: each only limited the number of timers of one long wait, so the test now fires at most 3 timers with `nextAsync()` of `createClock()` and checks the time of the grant.
- Why it stays here: `TestClock` of `@testrig/clock` counts only the armed timers. (When the copy was made, `TestClock` was in a package of this repo that depends on this one, a build cycle, which the [root ADR 0001](../../../docs/adr/0001-zukhruf-is-a-layered-standard-library.md) forbids.)

## Found when copy-check began to read shipped code (2026-12-16)

| Copy                                                                                                                                                                                                                    | Source                          | What changed                                               |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- | ---------------------------------------------------------- |
| the test "a NodeProcess whose parent is killed with SIGKILL ends, and so does its child" and the test "a started process whose parent is killed with SIGKILL ends, and so does its child" in `src/node-command.test.ts` | The same in `src/start.test.ts` | Nothing in the copied lines; the code around them differs. |
