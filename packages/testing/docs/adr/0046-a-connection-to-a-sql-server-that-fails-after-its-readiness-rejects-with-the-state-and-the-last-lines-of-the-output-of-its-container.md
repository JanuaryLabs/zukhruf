# A connection to a SQL Server that fails after its readiness rejects with the state and the last lines of the output of its container

Amended on 2026-12-10 by [ADR 0052](./0052-a-sql-server-keeps-a-stock-of-databases-made-ahead-and-database-takes-one-by-a-rename.md): a `SqlServer` handle has no `pool()`, so the connects that the package owns after readiness are the connections to master of `start()` and `database()` (the take, the refill and the create). They still reject with the state and the output of the container.

Status: Accepted 2026-12-03 (backlog #7105).

Decision-makers: Ezz decided the behavior: a connect that fails after readiness in `SqlServer.start()` and `database()` carries the state of the container and the last lines of its output, and the caller sees the error of the connection as the `cause` (2026-12-03). The zukhruf session of #7105 part B chose where it lives, from the code.

On CI, `start()` of `SqlServer` failed after 84.8 s with a bare `ConnectionError: Connection lost - socket hang up` (run 47131936038, `shared-servers.integration.test.ts:71`). Thirty starts under load on devbox did not reproduce it. A failure in the readiness wait already carries the output of the container: `serve()` rejects with "Container … was not ready:" and the output, and a container that exits first rejects with its exit code and output (ADR 0036). So the bare error came from a connection after readiness: the connect of `#createDatabase`, which `start()` and `database()` share, or a connect of the handle's `pool()`. Those errors had no container, no state and no output, so nothing told whether SQL Server had stopped.

## Decision

A connection to a SQL Server that fails after the server was ready rejects with a new `Error`. Its message names the container and its state, and holds the last 100 lines of its output. Its `cause` is the error of the connection. Both connects that the package owns after readiness do this: the connect of `#createDatabase` (`start()` and `database()`) and the connect of `pool()` of a handle.

- The state comes from an inspect of the container: "is running" (or another `State.Status`, such as "is paused"), or "exited with code N".
- The output is the tail of the logs, read when the connect fails. A shared server runs for hours, so its whole output is too long for an error, and a server that stops writes its last lines at the end.
- A container that the engine removed has no state and no output: a shared server has `AutoRemove`. The error then says "The engine removed the container.", with the same `cause`.
- An abort of the caller's signal rejects with its reason, as in ADR 0045.
- An engine that fails the read of the state or of the output rejects with that error, as `serve()` does when it reads the output of a server that was not ready.

The message: `A connection to container <id> failed. The container exited with code 137. The last lines of its output:` and then the lines.

## Considered Options

- **One place in the testbed, so every Docker-backed server gains it.** No place of the testbed sees these connects. `serve()` and `reuse()` resolve with a port; each server's driver connects through it later, in the server's own code (`#createDatabase` and `pool()` of `SqlServer`, `#session` of `Postgres` at `postgres.ts:425`, the connects of `MysqlFamilyServer`). Every server has to catch its own connects either way. Only `SqlServer` does it now, so the function stays in `sqlserver.ts` (Rule of Three, strike 1). For `Postgres`, `Mysql` and `Mariadb` to gain it, each wraps the connects it owns after readiness with the same read of the state and the output. At the third server, the function moves to `src/docker`, beside the readiness error of `serve()`.
- **Keep the error of the driver and add the facts to it.** The package wraps errors with a new `Error` and a `cause` (`serve()`, `waitUntilReady`). A driver error with a changed message would differ from them.
- **The whole output, as `serve()` gives.** `serve()` reads the output of a server that just started. A shared server that fails a connection hours later has run for hours, so its whole output would bury the end.

## Consequences

A failed connection on CI names the container, says whether SQL Server still runs or with which code it exited, and shows its last lines, so the next failure like run 47131936038 gives its own diagnosis. A connect that fails for another reason, such as a wrong option to `pool()`, gets the same error, with the container running. The error of a shared server that stopped has no output, because the engine removed the container with it. `Postgres`, `Mysql`, `Mariadb` and `ClickHouse` still reject with the bare error of their driver after readiness.

## Confirmation

The tests are in `src/databases/sqlserver.integration.test.ts`:

- 'a connection to a dedicated SQL Server whose container died after start() resolved rejects with the exit code and the last lines of the output of its container, with the error of the connection as its cause': the test kills the container through the engine, then `pool()` rejects with "exited with code 137" and the last 100 lines that the test reads from the engine. Before this change, `pool()` rejected with `ConnectionError: Failed to connect to 127.0.0.1:64445 - Could not connect (sequence)` alone.
- "a database() whose CREATE DATABASE connection the running shared server refuses after its readiness rejects with the container's state and the last lines of its output, with the error of the connection as its cause": a logon trigger refuses the third login of mssql. `connect()` of mssql 12.8.0 logs in twice, once for a test connection that it closes (`lib/base/connection-pool.js:552`) and once for its first request, so the readiness query makes logins 1 and 2 and the connect of `#createDatabase` makes login 3 (probed with a trigger that recorded each login: four logins of `node-mssql` for one `database()`). The error says "The container is running." and its output holds SQL Server's "Logon failed for login 'sa' due to trigger execution."
- 'a connection to a shared SQL Server that its engine removed after it died rejects with that removal, with the error of the connection as its cause'.

The mutation proof ran each mutant in the memory of the test processes (`~/.claude/scratch/7105-b-fix/prover/out.jsonl`): all 14 were caught. Dropping the output was caught by the first two tests, dropping the state by the first (exited) and the second (running), dropping the cause by all three, removing the catch in `#createDatabase` by the second, removing the catch in `pool()` by the first and the third, removing the `ContainerNotFoundError` case by the third, and a tail of 100,000 lines in place of 100 by the first. The suites `sqlserver.integration.test.ts` and `shared-servers.integration.test.ts` passed, 10 of 10 each, on Docker Desktop and on devbox.
