# Each call of a Docker-backed server, and the image build, takes the caller's signal, and each wait on its path ends at its abort

Tests changed on 2026-12-29 (#11961): the test that reproduced #6218 and the test of a wait for the build lock are deleted. `signal.integration.test.ts` keeps the readiness of `Postgres` `start()` and the CREATE DATABASE of its `database()`.

Superseded in part on 2026-12-23 (#5785) for the database record and the shared server. The undo step of a database is recorded with the caller's signal, in place of the record. The calls of a process for one shared server share its acquisition, so an abort ends the wait of its own caller, and the process keeps its use of the server until it exits. The hold of a reaper, the process lease and the sweep lease are gone ([ADR 0060](./0060-what-a-test-process-creates-on-an-engine-belongs-to-its-docker-owner.md)).

Superseded in part on 2026-12-22 (#8564, #9656) for the leases. The build lease is a lease of `@zukhruf/docker-lease`: the abort of a waiter ends its wait, and the abort of the builder ends its build and frees the lease with no wait for the engine, so the next caller builds. `EngineLease` is gone: `hold()`, `acquire()` and `released()` of [`@zukhruf/docker-lease`](../../../docker-lease/README.md) take the signal, and an abort during the create of a lease removes the container that still comes.

Status: Accepted 2026-12-03 (backlog #6218).

Decision-makers: Ezz decided the scope, "every server": `database()` and `start()` of each Docker-backed server and `DockerTestbed.image()` take `{ signal }`, threaded through every wait of the call (2026-12-03). The zukhruf session of #6218 built it.

The first build of the shared SQL Server image with Full-Text Search stalled every SQL Server test of `retrieval` on CI to its 300 s limit with no error (run 46423150772). The waits of that path had no signal and no time limit: the pull of the base (`pulledBase`), `images.inspect`, `EngineLease.take`, and `EngineLease.gone`, which already took `CancelOptions` but got only a clock (`DockerTestbed.image`). A test's own limit, `t.signal`, could not reach them, because `SqlServer.database()` and `start()` took no options.

The reproduction (`packages/testing/src/docker/testbed.integration.test.ts`, 'a caller that waits for an image another caller builds settles when its signal aborts, before that build ends (#6218)') failed on its order: the waiter resolved after the build, though its signal aborted while it waited in `EngineLease.gone`, and it asked the engine about the lease every 5 s after the abort (`~/.claude/scratch/6218/probe1.log`, `probe3.log`).

Go testcontainers gives a `context.Context` to each call that waits, such as `postgres.Run(ctx, image, …)` and `GenericContainer(ctx, request)`, and .NET Testcontainers a `CancellationToken` to `StartAsync`. Node's form of the same is an `AbortSignal` in the options, the `CancelOptions` of `@zukhruf/docker`.

## Decision

Each of these calls takes `CancelOptions`, optional, as its last parameter:

- `database()` and `start()` of `Postgres`, `Mysql`, `Mariadb` (through `MysqlFamilyServer`) and `SqlServer`, `start()` of `ClickHouse`, and `database()` of a Postgres template.
- `DockerTestbed.image(tag, build, { signal })`. `build(docker, { signal })` gets the signal too, so an abort of the builder's caller cancels the build, and the build lease goes; a waiter then takes it.
- `serve()` and `reuse()` take it in their `ServiceOptions`, and `client()` and `defaults()` take it, since the servers wait on them.

The signal reaches each wait of the call: the engine's connection, the hold of the run's reaper, the process lease and the sweep lease of a shared server, the pull of a missing image and of the SQL Server base, `images.inspect`, `EngineLease.take` and `EngineLease.gone`, the build, the start of the container, readiness, the waits before the database record, and the statements that create the database. A wait on something that other callers share, such as the engine's connection, the reaper's hold, the process lease or the engine's memory, ends for this caller only: the shared work goes on.

The create of a dedicated container and of a database record takes no signal. The engine answers it at once, and an abort after the engine made the object would leave it with no owner. The step after it takes the signal and removes the object when it fails: a start that the abort ends removes its container, and a CREATE DATABASE that the abort ends drops its database and removes its record. The create of a lease keeps its signal, as the reaper's creator lease needs at its readiness bound (ADR 0033): a lease that the engine made after the abort stays `created`, and the next waiter removes it after PATIENCE (`EngineLease.gone`). A start of a lease that the abort ends removes the lease.

A wait that the signal aborts rejects with `signal.reason`, an `AbortError` for `t.signal`. `serve()` removes its container first and rejects with that reason, not with the container's output. Readiness rejects with the reason also when the wait strategy rejects with an error of its own at the abort. The drivers that take no signal end their wait in their own way: a Postgres template's session ends its connection, which ends its wait for the build lock, and SQL Server's CREATE DATABASE batch is cancelled (`request.cancel()`), which ends its wait for the application lock of ADR 0044.

## Considered Options

- **A time limit for each wait, such as one for the build lease.** It picks a number for a build whose length depends on the network and the engine; the test's own limit already exists, and the signal gives it to the wait.
- **A signal on `SqlServer` only, where the stall was seen.** Every server waits on the same testbed paths (readiness, leases, pulls), so the same stall can hold each of them. Ezz chose every server.
- **A new option type.** `CancelOptions` of `@zukhruf/docker` is the type that the engine calls, `EngineLease.gone` and `succeeded` already take.

## Consequences

- A test that passes `{ signal: t.signal }` fails at its own limit with an `AbortError`, and its call leaves no lease, container or connection of its own: a hung wait no longer outlives the test.
- Every current caller still compiles: the option is optional. Hosts adopt `t.signal` call by call.
- A request that the engine received before the abort can still finish on the engine: a CREATE DATABASE exec that was created runs no command, since its start never comes.
- `build` that ignores its signal keeps the build lease until it ends; the waiters' own signals still end their waits.
- `SqlServer.emulation()` (a static probe), `DockerTestbed.start()`, `run()`, `volume()` and `directory()` take no signal: no server call waits on them.

## Confirmation

- The reproduction test above passes: the waiter settles first, with an `AbortError`.
- `src/databases/signal.integration.test.ts` holds one wait of each call at an engine proxy, aborts the signal, and checks that the call rejects with the signal's reason, that it ended its request, and that a dedicated server's container is gone: readiness of `Postgres`, `Mysql`, `Mariadb` and `ClickHouse` `start()`, the CREATE DATABASE of their `database()`, and the pull of SQL Server's base for both calls.
- `postgres-template.integration.test.ts` checks that a template's `database()` that waits for the build lock rejects with the reason before the other build ends.
