# Code that is in two places

This repository follows the Rule of Three, and it counts places, not packages. The first place writes the code. A second place copies it, and a note records the copy. A third place extracts the code to one home, and the copies go. The count says when, never the shape: the shared code is designed from the leading tools and the copies are forced onto it.

This note records the code that is in two places inside the mutex. While both places exist, a fix to one place goes into the other place too, and the commit names both files. A third place is the time to extract the code. The last two sections record the code and the test helpers that are in more than two places.

The paths are in `packages/mutex/src/lock-stores`. The code that the single flight copied from the mutex has [its own note](../../single-flight/docs/copied-from-mutex.md).

## In two places

**The message of a closed client.**

- Places: `close` and `#assertUsable` of `RemoteLockClient` (`remote/remote-lock-client.ts`).
- Same: the text `'This lock client is closed.'`.
- Differs: `close` rejects each request that waits for its answer. `#assertUsable` throws for a request that comes after `close`.

**The options of the two coordinators.**

- Places: `ThreadLockCoordinatorOptions` and the constructor of `ThreadLockCoordinator` (`thread/thread-lock-coordinator.ts`), and `IpcLockCoordinatorOptions` and the constructor of `IpcLockCoordinator` (`ipc/ipc-lock-coordinator.ts`).
- Same: one optional `tokens` option with the same comment, and the default `new CounterTokenSource()`. The constructor makes a `LockCoordinator`, gives it to `DelegatingLockStore`, and keeps it for `adopt`.
- Differs: only the names, and the connection that `adopt` makes: a `WorkerConnection` or a `ChildProcessConnection`.
- Not counted: `MemoryStore` (`memory/memory-store.ts`) has the same default `tokens`, but no other part of this code. It grants keys itself, with no coordinator and no `adopt`. Each lock store sets the default token source for its own reach ([the table in Fencing tokens](./concepts/fencing-tokens.md)). Thus a change to the default of one reach does not change the default of another reach.

**The forwarders of a lock store.**

- Places: `DelegatingLockStore` (`remote/delegating-lock-store.ts`), and `SocketStore` (`socket/socket-store.ts`).
- Same: `acquire`, `tryAcquire` and `isHeld` give each call to the lock store that does the work.
- Differs: `SocketStore` gives each call to its own `RemoteLockClient`. Its `acquire` and `tryAcquire` first refuse a key that is too long to reassert (backlog #10913, after the single flight's `7e78ffb73`); [the single flight's note](../../single-flight/docs/copied-from-mutex.md#knowledge-shared-with-the-mutex) records that rule. `SocketStore` extends `EventEmitter` for its role events, and a class has only one base class, so it cannot extend `DelegatingLockStore`. A new operation of `LockStore` goes into both places, as `isHeld` did in fb6456b.

**The second check under the reclaim lock.**

- Places: `#evictIfGone` of `LockFileStore` (`file-system/lock-file-store.ts`), and `#evictGoneHeads` of `TicketQueueFileStore` (`file-system/ticket-queue-file-store.ts`).
- Same: `CallerPresence.judge` found the caller gone. Under the reclaim lock, the lock store reads the record again. When the record does not name that caller now, another waiter evicted it first, and the lock store stops. Otherwise the lock store removes the caller from the record, and then deletes the presence file of the caller.
- Differs: `LockFileStore` deletes the lock file. `TicketQueueFileStore` writes the other tickets back, and then does the same for the next ticket while its caller is gone too.

**The longest suffix of the two file stores.**

- Places: `longestSuffix` of `LockFileStore` and of `TicketQueueFileStore`.
- Same: `Math.max(CallerPresence.suffixLength, draftSuffixLength)`.
- Differs: only the comment. In `LockFileStore`, `createExclusive` writes the draft. In `TicketQueueFileStore`, `atomicWrite` writes it.
- Not counted: `SqliteStore.longestSuffix` (`sqlite/sqlite-store.ts`) is `'-journal'.length`. It keeps the file names that published versions gave the keys, so it does not come from the files that the lock store makes.

**The read of one JSON line: no longer in two places.**
Since backlog #9490, `SocketConnection` (`socket/socket-connection.ts`) reads the socket with `JsonLinesDecoder` of `@zukhruf/json`, so `parse` in `socket/handshake.ts` is the one `JSON.parse` of a socket line left in this package. They differ in kind anyway: a line that is not JSON closes the connection, because the framing is broken ([ADR 0017](./adr/0017-a-connection-closes-only-when-its-framing-breaks.md)), but `parse` gives `undefined`, and the handshake reads that as no `hello` or no answer. The write side is in one place: `jsonLine` (`socket/json-line.ts`).

**The listeners for the end of a session from a pool.**

- Places: `watch` of the `GET_LOCK` dialect of MySQL and MariaDB (`mysql/get-lock-dialect.ts`), and `onEnd` of the borrowed pg client of `@zukhruf/sql` (`packages/sql/src/pg/node-postgres-queryable.ts`).
- Same: each makes the listeners `failed` and `closed`, puts them on `'error'` and `'end'`, and gives a `Disposable` that takes both off. `failed` calls `ended` with the error of the session.
- Differs: `closed` calls `ended` with an `Error` that names the server in `watch`, and with `undefined` in `onEnd`. `watch` listens on a `GetLockSession`, and `onEnd` listens on the client of `pg`.

Backlog #2899 extracts this code at a third place.

**Not counted: the lifecycle of a Docker engine claim.** `Claim` of `DockerEngineStore` (`docker/docker-engine-store.ts`) has a heartbeat, a lost lease, and a release, as the key session of the session core has. But a claim is a container, not a session: it is a lease of `@zukhruf/docker-lease`, and it climbs a ladder for its token. Thus it differs in kind, and it stays in its store. It uses only the in-process turn (`shared/in-process-turns.ts`) and the key digest (`shared/key-digest.ts`).

**The magic numbers of the network file systems.**

- Places: `networkFileSystems` in `packages/mutex/src/testing/network-mount.ts`, and in `packages/fs/src/local-directory.test.ts`.
- Same: the 13 pairs of a name and the `f_type` that the `statfs` of Linux gives for that network file system, from NFS (`0x6969`) to 9p (`0x01021997`). Each test file makes a test for each pair.
- Differs: nothing in the code.
- Why it stays: this knowledge is only in this repository, and no package exports a shared test module. `linuxNetworkFileSystems` in `packages/fs/src/local-directory.ts` has the same numbers, but it is the code under test. A test that imports that table cannot find a wrong number in it. Thus each test file keeps its own table.

**The tickets in a queue file (test helper).**

- Places: `ticketsIn` in `file-system/presence.test.ts` and in `file-system/ticket-queue-file-store.test.ts`.
- Same: each helper reads the queue file and counts its tickets.
- Differs: the copy in `presence.test.ts` gives 0 for a missing file, and counts line ends. The copy in `ticket-queue-file-store.test.ts` throws an error for a missing file, and counts lines that are not empty.

**The socket of a directory (test helper).**

- Places: one, `directorySocket` in `src/testing/directory-socket.ts`. The stand-in leaders and peers of `socket/handshake.test.ts`, `socket/socket-store.test.ts`, `socket/socket-store-coordinator.test.ts`, `socket/socket-store-reconnect.test.ts` and `socket/wire-compatibility.test.ts` import it.
- What it spells out: the name of the socket, the first 32 hex digits of the SHA-256 of the real path of the directory ([ADR 0046](./adr/0046-the-socket-of-a-directory-is-a-plain-pipe-named-by-a-hash-of-the-folder.md)). The store makes the same name, but the tests do not import it from the store: the name is part of the wire.
- Not counted: `PipeEndpoint` of `@zukhruf/pipes` puts the name in its folder, and it is the code under test for that rule. `pipeFor` in `socket/wire-compatibility.test.ts` spells out the whole Windows pipe name, because that test pins it.

**The file stores of a test (test helper).**

- Places: `stores` in `file-system/presence.test.ts` and in `file-system/reclaim-lock.test.ts`.
- Same: the name, the URL and the `create` function of `LockFileStore` and of `TicketQueueFileStore`.
- Differs: `reclaim-lock.test.ts` adds `evictionStep`.
- Not counted: `stores` in `file-system/containers.test.ts` holds only the names, because its stores run in a container.

**The holders of a presence file (test helper).** The source was `src/listener-presence.test.ts` of `@zukhruf/sqlite-notify` (#6437). It and the copy of `@zukhruf/pool` went with the classes that they tested (#9684).

- Places: `momentaryHolders` in `file-system/caller-presence.test.ts` and in `src/presence.test.ts` of `@zukhruf/fs`.
- Same: two holders, a check that reads the file in a read-only transaction and a deleter that holds its `FileLock`, and a take that a `setTimeout` of 100 ms lets through.
- Differs: the copy here writes the path of `CallerPresence`, and the fs copy opens an ended presence and calls `Presence.open`.
- Why it stays: test helpers stay copied across packages, and no package exports a shared test module. A fix in one copy goes into the other, and the commit names both files.

**The skip outside POSIX (test helper).**

- Places: `posixOnly` in `file-system/presence.test.ts` and in `sqlite/sqlite-store.test.ts`.
- Same: each helper skips a test on Windows.
- Differs: the reason of the skip.

**The helpers of the MariaDB and MySQL subjects (test helper).**

- Places: `packages/mutex/src/testing/subjects/mariadb.ts` and `packages/mutex/src/testing/subjects/mysql.ts`.
- Same: the steps of three blocks: the store with its disposal, the session of `silentlyReconnecting` over `silentlyReconnectingSession` (`src/testing/silently-reconnecting-session.ts`, which the Postgres subject also uses), and `watched` of `sessionControl`, each written for its own driver (`mariadb` here, `mysql2` there); and `kill` of `silentlyReconnecting`, which waits until `information_schema.PROCESSLIST` no longer lists the killed connection, because the server frees its `GET_LOCK` locks only when the killed thread ends (#3053).
- Differs: the imports, the fixture, and the pool of each driver. Each connect of the MariaDB subject sets `connectTimeout` (see the next entry); `mysql2` already waits 10 s.

**The connect limit of a MariaDB test (test helper).**

- Places: `connectTimeout` in `packages/testing/src/databases/mariadb.ts` (not exported), and the exported `connectTimeout` in `packages/mutex/src/testing/subjects/mariadb.ts`, which `mariadb/mariadb-store.test.ts` imports.
- Same: the value, 10 000 ms, the MariaDB server's own `connect_timeout`, and its reason: the `mariadb` driver's default, 1000 ms, times the whole handshake, and over an `ssh://` engine the handshake costs about three round trips of the link (#6194). Each connect puts it before the spread of its config, so a caller's `connectTimeout` wins.
- Differs: the fixture gives it to its own pools, to the connection of its `KILL CONNECTION`, and to the `connectionString` of each `Mariadb` handle as the driver's URL option `?connectTimeout=10000` (`connectionStringOptions`, 8acaa57a). mutex gives it to its one-try `mariadb.createConnection` calls: five in the subject and two in `mariadb-store.test.ts`.
- Why it stays: the owner chose not to export it from `@zukhruf/testing/mariadb` (#6194). A change to the value or its reason goes into both files. Backlog #6642 extracts it at a third place.

**The test of a user with few grants.**

- Places: `mariadb/mariadb-store.test.ts` and `mysql/mysql-store.test.ts`.
- Same: the act and the assert. The token is 1 for a user that has only the grants that the store page names.
- Differs: the grants. MariaDB gives `SELECT` and `INSERT` on the sequence. MySQL gives `SELECT` and `UPDATE` on the token table.

**The arrange step of a look at a holder in another process or thread.**

- Places: `packages/mutex/src/lock-stores/on-disk.test.ts`, `packages/mutex/src/lock-stores/processes.test.ts` and `thread/thread-store.test.ts`.
- Same: a fixture, a host, and a holder that takes the key. These lines are the arrange step of each test.
- Why it stays: each test has its own arrange step, and a test has no lifecycle hooks. Thus the Rule of Three does not ask to extract these lines.

**Not counted: test helpers with one name and different knowledge.** Each of these has its name in three or more places, but each place holds other knowledge. Thus they stay with each test.

- `holderSource`: each child process holds a key of another lock store, in another place. One runs in a container, and one has no `Mutex`.
- `storeOver`, `storeOn`, `sessionControl`, `poolControl` and `poolOf`: each one uses the driver of its server. The MariaDB and MySQL subjects are the exception: see [the helpers of the MariaDB and MySQL subjects](#in-two-places).
- `heartbeatInterval`, `sequence` and `image`: each test file sets the value for its own test.
- `askLeader` in `socket/handshake.test.ts`, `publishedPeer` in `socket/wire-compatibility.test.ts` and `rawPeer` in `socket/socket-store-coordinator.test.ts`: each client keeps another thing, and only `rawPeer` does the handshake.
- `outcomeOf` in `docker/docker-engine-store.test.ts`: it also reports a promise that did not settle.

Four more test helpers of the mutex are also in other packages. `onStatfs`, with the replacement of `statfs` in `testing/network-mount.ts`, is in five places, `mountAs` and `LosableElection` are in three places, and [the ledger of the election](../../election/docs/copied-code.md#test-helpers-in-more-than-two-places) records them. `listening` is in two places, and [the note of the single flight](../../single-flight/docs/copied-from-mutex.md#tests-copied) records it. `renames` in `lock-stores/file-system/ticket-queue-file-store.test.ts` replaces `rename` of `node:fs/promises` the same way for the Act of one test, and [the ledger of fs](../../fs/docs/copied-code.md#copied-the-same-replacement-on-other-targets-8550) records it with the other places of that replacement (#8550).

**The codes of a Windows refusal.**

- Places: `isRefusedForNow` in `packages/fs/src/patiently.ts` (not exported), and `isRefusedByWindows` in `sqlite/holder-record.ts`.
- Same: the error is a refusal only on `win32`, with the code `EPERM`, `EACCES` or `EBUSY`, read with `isErrno` (ADR 0011 of `@zukhruf/fs`).
- Differs: `patiently` retries the refused operation for a while; `#clearEarlierHolders` leaves the refused delete for the next holder, so the grant never fails on it.

Backlog #4919 extracts the predicate at a third place.

**The engine of the context and the skip of a test that needs a local unix:// engine (test helper), copied from `@zukhruf/testing`.**

- Places: `engineHost` and `proxyless` in `../testing/subjects/docker-engine.ts` (the skip of the proxy tests of `docker/docker-engine-store.test.ts` and of the lease loss of `sessions.test.ts`), and `engine` and `proxyless` in `packages/testing/src/testing/current-engine.ts` of `@zukhruf/testing` (the source).
- Same: the host of the current context of `Docker.contexts`, and a skip with the reason `the engine proxy forwards to a local unix:// engine only, not <host>` for an engine that is not `unix://`.
- Differs: the copy is a `const` of the test support of this package, because a package exports no test support. Until #7229 (step c) the tests of a proxy here reached an ssh:// engine through the `docker.sock` of the global setup's run, so they needed no skip.
- Backlog: to file, waiting for a third place.

**The count of permits of a semaphore.**

- Places: the constructor of `Semaphore` (`../semaphore/semaphore.ts`, this package) and the constructor of `SemaphoreSlim` of `@zukhruf/async` (`packages/async/src/semaphore-slim.ts`).
- Same: the check that `permits` is a positive integer, and its `RangeError` with the text `permits must be a positive integer, not <permits>`.
- Differs: nothing; the check is private to `@zukhruf/async`, which exports no helper for another package (root ADR 0001, rule 8: no internal package), and `@zukhruf/async` cannot import this package, which imports it. Until 2026-12-05 the two packages were also in different layers (22ce5487).
- Backlog: #6932 waits for a third semaphore, the time to extract the check.

## In more than two places

The Rule of Three asks to extract the code below. It is not extracted yet. Until it is, a fix to one place goes into each place, and the commit names each file.

**The class of a warning of a failure that no caller hears.** Sixteen places in this repository and two in another, one class for each type, by the maintainer's choice (#3619, backlog #4938; the shape of root ADR 0010, #5472; a class for each type, root ADR 0011, #5474).

- Places: `TermWarning` (`packages/election/src/term-warning.ts`), `CreateExclusiveWarning` (`packages/fs/src/create-exclusive-warning.ts`), `LeaderSelectorWarning` (`packages/election/src/leader-selector-warning.ts`), `MutexWarning` (`packages/mutex/src/mutex/mutex-warning.ts`), `DockerEngineStoreWarning` (`docker/docker-engine-store-warning.ts`), `LockServerWarning` (`socket/lock-server-warning.ts`), `PoolWarning` (`packages/pool/src/pool-warning.ts`), `SqliteJobQueueWarning` (`packages/sqlite/queue/src/sqlite-job-queue-warning.ts`), `TimekeeperWarning` (`packages/sqlite/queue/src/timekeeper-warning.ts`), `SharedConnectionWarning` (`packages/ssh/src/control/shared-connection-warning.ts`), `ServerWarning` (`packages/rpc/src/error/server-warning.ts`), `ClientWarning` (`packages/rpc/src/error/client-warning.ts`), `DockerLeaseWarning` (`packages/docker-lease/src/docker-lease-warning.ts`), `LogsDroppedWarning` (`packages/evlog/src/logs-dropped-warning.ts`), `CoalescingWarning` (`packages/model-middleware/src/coalescing.ts`) and `PendingFileWarning` (`packages/fs/src/pending-file-warning.ts`).
- Same: a class that `extends Error`, with a literal `code`, a `detail` from its subject, and ``super(`<what failed>, and <what next>: ${Error.isError(failure) ? failure.message : String(failure)}`, { cause: failure })``: the failure goes to the process, which keeps running, as the `cause` of a warning with its own type, code and subject. Each site emits `process.emitWarning(new <Type>Warning(error, subject))`. `zukhruf/require-warning-code` of `@zukhruf/eslint` holds each `emitWarning` place to a code, and refuses the `Object.assign(…)` form.
- Differs: the message, the name, the code and the subject of each class; `PoolWarning` and `SqliteJobQueueWarning` take the code in their subject, and the code sets the message. `ServerWarning` and `ClientWarning` take the text of the failure from `readText` (`packages/rpc/src/error/error-codec.ts`), not from the template of "Same", and each has its own sentence for a value that has no readable message (23fd1e74b). `LogsDroppedWarning` has a reason and a count in its message, and an optional cause. `PendingFileWarning` has the message of `CreateExclusiveWarning`.
- Moved out: `PeriodicSchedulerWarning` and `LockWarning` left with `@zukhruf/mteb` for its own repository, [ezzabuzaid/mteb](https://github.com/ezzabuzaid/mteb), in `packages/mteb/src/dependencies/` there (#6832). Its exit handler of the CO₂ tracker emits its `LockWarning` with `process.emit('warning', …)`, because the next tick of `emitWarning` never runs at exit.

The maintainer chose the copies over a shared helper on 2026-11-20, and again on 2026-11-24 ("Inline now, file the helper"). On 2026-11-24 he chose a class for each type over a helper: "I don't like the warning abstraction. instead of we should have own class that each place does like process.emitWarning(new class)". A fix to the shape goes into each class.

**The warnings that a test hears (test helper), copied from `@zukhruf/sqlite-queue`: gone (#9471).** `WarningsHeardHere` and `hearers` were in `packages/mutex/src/mutex/acquire-modes.test.ts` (#7033) and `packages/mutex/src/mutex-election.test.ts`, and in `packages/election/src/leader-election.test.ts` and `packages/election/src/leader-selector.test.ts` (094c81c3). Each copy ran a scope in its own `AsyncLocalStorage` and kept a process warning only when that storage held the scope's token. Every test that used them ran its whole body in that scope, so `getTestContext()` of `node:test` (Node 26.1 and later) names the same test, also inside the `'warning'` listener: `process.emitWarning` delivers on a nextTick armed in the context of its caller. Each test now keeps a warning only when `getTestContext()` is the test itself, as `src/lock-stores/socket/electing-connector.test.ts` does with its sockets, and no copy is left. The source, `packages/sqlite/queue/src/testing/warnings-heard-here.ts` (a3df9bd7), was deleted on 2026-12-15 (#8448) with its last user.

**The tests of an error that names a key of any size.**

- Places: "The errors of a coordinator for a key of any size" in `packages/mutex/src/errors.test.ts`, "The errors of a joined flight for a key of any size" in `packages/single-flight/src/errors.test.ts`, and the last three tests of `packages/lease/src/lease-lost-error.test.ts` (#10914).
- Same: a key of 128 characters is whole in the message, a key of 129 characters is cut there and whole on the error, and a flat key of 256 MiB does not end the process.
- Differs: the error classes and their messages. The lease has one class, so its tests have no table.
- Why it stays: each test pins the message of a class of its own package, and no package exports a shared test module. The rule itself is in one place, `quote` of `@zukhruf/errors`. A change to the limit of `quote` goes into each place.

## Moved to `@zukhruf/rpc`

**The transport and the map of the requests that wait for an answer.** This code is no longer in this package (#4984). `Connection`, `Connector`, `ConnectionSupervisor`, `ConnectionClosedError`, the envelope and the four channel adapters (`WorkerConnection`, `ParentPortConnection`, `ChildProcessConnection`, `ProcessChannelConnection`) moved to `@zukhruf/rpc`, which carries this package's messages in the envelope of the tag `'@lock'` (`lockChannel` in `remote/protocol.ts`), byte for byte as before. The map of the requests (#2538) was in three places: `RemoteLockClient`, `Queries` and the single flight's `FlightClient`. It is `PendingCalls` of `@zukhruf/rpc` now: `RemoteLockClient` keeps its acquires and tries in one table and its looks in another, each call holding the link while it waits (`ConnectionSupervisor.hold()`, rpc ADR 0004); an acquire and a look go again after a loss, and a try is answered busy when the next connection opens (rpc ADR 0001). The rows of the two kinds of adapter moved to [the note of `@zukhruf/rpc`](../../rpc/docs/copied-code.md). The single flight's copy of `remote/` is gone too ([its note](../../single-flight/docs/copied-from-mutex.md)).

## Moved to `@zukhruf/fs`

**A presence that outlasts its record.** This code is no longer a copy. The knowledge moved to `Presence` of `@zukhruf/fs` ([its ADR 0007](../../fs/docs/adr/0007-a-presence-is-a-file-lock-that-its-owner-holds-while-it-lives.md), #5463): an owner holds a file lock on a file of its own from before its record appears until after the record is gone, and a deleter deletes another owner's file only while it holds the lock, in the order of each system. It was in four places: `Presence` of this package (now `CallerPresence`), `SessionDirectory` with `SessionRecord`, `ListenerPresence` of `@zukhruf/sqlite-notify`, and the install lease of `@zukhruf/git-hooks`. Three of them join a `PresenceGroup` of `@zukhruf/fs` now (#9684): it names the files `<name>.presence`, and a missing file is an ended member. Each place keeps its own records, and `CallerPresence` keeps its names of files and its rule for a missing file too:

- `CallerPresence` (`file-system/caller-presence.ts`) keeps `pathOf`, `judge`, `isNamedCallerPresent`, and the rule that a missing presence file is a fault while the record names the caller. The delete of a gone caller's file now holds its lock.
- `SessionDirectory` (`socket/session-directory.ts`) keeps the records `sessions/<id>.json`, their listing and the recovery. Its presences are a `PresenceGroup` of `@zukhruf/fs` in the same folder ([its ADR 0019](../../fs/docs/adr/0019-a-presence-group-is-a-folder-with-a-presence-for-each-member.md), #9684), so its own wait for a held file (`#takePresence`), its paths of the presence files and the class `SessionRecord` are gone. A recorded session that is no member of the group stopped.

## Found when copy-check began to read shipped code (2026-12-16)

| Copy                                                              | Source                                                        | What changed                                         |
| ----------------------------------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------- |
| `lockNameArgument` in `src/lock-stores/mysql/get-lock-dialect.ts` | `digestOf` in `src/lock-stores/docker/docker-engine-store.ts` | Only the name; the body is the same token for token. |
