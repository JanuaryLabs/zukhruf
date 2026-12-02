# Code copied into this package

This package keeps a few small files and checks that other packages also have. Each one is listed here with its source and what changed, so that a fix in one copy goes into each copy, and the commit names all of them.

| Copy                                                                                                    | Source                                                                                          | What changed                                                                                                                                                                                                                                                                                                                                                                                    | Backlog                                              |
| ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `succeed` in `src/sqlite/sqlite-election.test.ts`                                                       | `succeed` in `src/sqlite/sqlite-election.pipe.test.ts`                                          | Nothing. A successor wins and resigns, so the socket file of a killed last leader goes away.                                                                                                                                                                                                                                                                                                    | #4446                                                |
| The decimal check in `readEpoch` of `src/sqlite/sqlite-election.ts`                                     | `FencingToken.parse` in `packages/fencing/src/fencing-token.ts`                                 | The check is inline in `readEpoch`. It throws a `SyntaxError` instead of returning `null`.                                                                                                                                                                                                                                                                                                      | — (root ADR 0001 rule 4: a tiny helper stays a copy) |
| `EPOCH_LIMIT` in `src/sqlite/sqlite-election.ts`                                                        | `EPOCH_LIMIT` in `packages/fencing/src/epoch-token-source.ts`                                   | Nothing: `1n << 31n`. `SqliteElection` rejects a campaign whose next epoch reaches it, so `EpochTokenSource` takes each of its epochs (ADR 0011).                                                                                                                                                                                                                                               | — (root ADR 0001 rule 4: a tiny helper stays a copy) |
| `ScriptedElection` and `Script` in `src/leader-selector.test.ts`                                        | `ScriptedElection` and `Script` in `src/leader-election.test.ts`                                | Nothing. The tests of `LeaderSelector` that ran over a key of the mutex run over it (#5427). Two places in one package: a third place moves it into `src/testing`. Until then, a fix goes into both copies, and the commit names both files.                                                                                                                                                    | #6147                                                |
| `WarningsHeardHere` and `hearers` in `src/leader-election.test.ts` and in `src/leader-selector.test.ts` | `WarningsHeardHere` and `hearers` in `packages/sqlite/queue/src/testing/warnings-heard-here.ts` | The code is byte-identical, but each copy is a `const` of its test file, not an export, and its comment says that a replaced `process.emitWarning` would take the warnings of the tests beside it (ADR 0026 of `@zukhruf/nx`). Two places in one package: a third place moves it into `src/testing`. Until then, a fix goes into each copy and into the source, and the commit names each file. | #6918                                                |

The tests keep no copy of `fact-timeout.ts`. A wait in a test ends at the limit of the test, `t.signal` (backlog #4205). The process of a test is no copy: the tests start it with `NodeCommand` of `@zukhruf/process`. The temporary directory of the tests is `TemporaryFiles` of `@zukhruf/fs`, so this package keeps no copy of `scratch-directory.ts`. The claim of `SqliteElection` is a `FileLock` of `@zukhruf/fs`, so this package keeps no copy of the SQLite result-code checks.

The epoch file holds decimal digits, as each counter file of `@zukhruf/fencing` does. ADR 0001 of `@zukhruf/fencing` says that an election does not depend on that package, so this package keeps a copy of the decimal check of `FencingToken.parse`. Rule 4 of the root ADR 0001 keeps such a tiny helper as a copy.

## The election is in one place

This package is the election of the mutex and the single flight, made into one campaign with a subclass for each backend. Both packages use it since 2026-10-10, and their copies are deleted. Thus no other package keeps a copy of the election now.

What changed from the copies that the mutex and the single flight had:

- The campaign is the abstract class `LeaderElection`. The SQLite claim is its subclass `SqliteElection`.
- The claim file and the epoch file are options (`claimFile`, `epochFile`). The mutex uses `leader.lock` and `leader.epoch`. The single flight uses `flight.lock` and `flight.epoch`.
- `Leadership` is `Term`. A term is a lease of `@zukhruf/lease`: its `signal` aborts with `LeaseLostError` when the backend takes the claim away. A second `resign` waits for the first.
- `campaign` takes a `signal`, and a claim won after it aborted is given up.
- The claim is a `FileLock` of `@zukhruf/fs`. Its journal is in memory, so a leader that dies leaves no `<claimFile>-journal` file. The locks are the same as with the default journal.

## Test helpers in more than two places

Four test helpers are in the tests of this package and in the tests of two other packages. Root ADR 0001 (rule 2) keeps the test helpers of different packages as copies, also after the third copy. [Testing ADR 0016](../../testing/docs/adr/0016-a-test-helper-goes-into-an-area-when-three-repositories-have-its-knowledge-and-it-does-not-use-mock.md) makes one exception: a test helper goes into `@zukhruf/testing` when three or more repositories have its knowledge and it does not use the `mock` of `node:test`. These four helpers are not in that exception. `mountAs` replaces `statfs` of `node:fs/promises` with `t.mock`. `onDisk`, with the replacement of `node:fs/promises` that it needs, and `recordDiskWrites`, which gives `onDisk` its fakes, are only in this repository, and Ezz ruled on 2026-12-02 that no API that replaces a function of a builtin module goes into `@zukhruf/testing` (#6308). `LosableElection` is only in this repository. Also, no package exports a shared test module. Thus each helper stays a copy. A fix to one place goes into each place, and the commit names each file.

**`recordDiskWrites`.** Three places.

- Places: `packages/election/src/sqlite/sqlite-election.test.ts`, `packages/fencing/src/file-token-source.test.ts` and `packages/fs/src/replace-in-one-step.test.ts`.
- Same: the type `DiskEvent`, and the helper gives the fakes `open` and `rename` for `onDisk` (below). The fake `open` records each `writeFile` and `sync` of the handle it gives, and the fake `rename` records each rename. A test runs its Act in `onDisk` with the helper as its disk, so the helper records only the calls of that test. Each fake calls the real function in `real`, so each call still goes to the real disk.
- Differs: the copies in fencing and fs are byte-identical, but the comment in fs has two more lines. These lines name the other two places and this ledger. The copy in this package has no `replacementIn`, and its comment does not name the Node APIs that it pins.

**`onDisk` and the replacement of `node:fs/promises`.** Five places.

- Places: `packages/election/src/sqlite/sqlite-election.test.ts`, `packages/fencing/src/file-token-source.test.ts`, `packages/fs/src/replace-in-one-step.test.ts`, `packages/fs/src/create-exclusive.test.ts` and `packages/sqlite/snapshot/src/exclusive-owner.test.ts`.
- Same: `real` keeps the real functions. At load, each file replaces them once on the default export of `node:fs/promises` with a function that calls the fake of the `onDisk` scope it runs in (the `AsyncLocalStorage` `disks`), or the real function outside any, and calls `syncBuiltinESMExports` once. `onDisk(disk, scope)` is `disks.run(disk, scope)`. The tests of a file run at the same time (ADR 0026 of `@zukhruf/nx`), so a fake reaches only the calls of its own test (#6308).
- Differs: the functions. This package, fencing and `replace-in-one-step.test.ts` replace `open` and `rename`, and their code is byte-identical. `create-exclusive.test.ts` replaces `writeFile`, `link` and `unlink`. The comment over the import of `node:fs/promises` names who imports the replaced functions. The two places in fs are also in [the ledger of fs](../../fs/docs/copied-code.md) (#6908). `exclusive-owner.test.ts` of `@zukhruf/sqlite-snapshot` replaces `mkdtempSync` of `node:fs`, and its scope `makingCopies(made, scope)` holds a record, not a fake: the replacement calls the real function and pushes the folder it made into the record (`records`), so a test counts only its own copies; it is also in [the ledger of sqlite-snapshot](../../sqlite/snapshot/docs/copied-code.md).

**`mountAs` and `within`.** Three places.

- Places: `packages/election/src/sqlite/sqlite-election.test.ts`, `packages/fs/src/local-directory.test.ts` and `packages/mutex/src/testing/network-mount.ts`.
- Same: `within` tells if a path is a directory or is in that directory. `mountAs` takes `t`, and makes `statfs` give `type` for the directory and for each path in it, as a mount of that file system does. Each other path gets the real answer.
- Differs: the code is byte-identical. The comment in fs has two more lines that name the other two places and this ledger.

**`LosableElection`.** Three places.

- Places: `packages/election/src/sqlite/sqlite-election.test.ts`, `packages/mutex/src/lock-stores/socket/lock-server.test.ts` and `packages/single-flight/src/coordinator/flight-server.test.ts`.
- Same: a subclass of `SqliteElection` that takes a `loss` signal. Its `watch` calls `lose` when `loss` aborts. Its leader still sends heartbeats, because the pipe of the term sends them, not the `watch` of `SqliteElection`. SQLite never takes the claim from a leader that lives, so only this backend shows what a lost term does.
- Differs: the claim file and the epoch file. This package uses `term.lock` and `term.epoch`, the mutex uses `leader.lock` and `leader.epoch`, and the single flight uses `flight.lock` and `flight.epoch`. The comment names the tests of each package.

## Code that the hung-leader design moved

[ADR 0008](./adr/0008-the-backend-owns-the-wait-between-two-tries-and-poll-leaves-the-campaign.md), [ADR 0009](./adr/0009-a-process-that-does-not-campaign-observes-the-leader.md), backlog #4371.

- **The back-off.** The wait of `SqliteElection` after a failed connect is `Backoff` of `@zukhruf/async`, so this package keeps no copy. The `ElectingConnector` of `@zukhruf/mutex` and its copy in `@zukhruf/single-flight` are the other two places of the design, and they use `Backoff` too when they move to the observer.
- **`LosableElection`.** The three copies differ only in their file names.
- **No copy of `notify()`.** The first version of this paper made the campaign a second copy of pg-boss's `notify()`, after the port in `packages/sqlite/queue/src/timers.ts` and `src/worker.ts:157-165`. The campaign no longer waits on a period, so that copy does not come.

## Copied by `@zukhruf/sqlite-queue`

`src/clean-up-after.ts` is copied to `packages/sqlite/queue/src/parity/clean-up-after.ts`, strike 2 across packages (backlog #6621, #6563): mirror every fix in both copies and name both files in the commit. `cleanUpAfterFailure` is the same byte for byte; the copy's `cleanUpAfter` gives the value of its body. The ledger with what is the same and what differs is in [sqlite-queue's copied-code.md](../../sqlite/queue/docs/copied-code.md).
