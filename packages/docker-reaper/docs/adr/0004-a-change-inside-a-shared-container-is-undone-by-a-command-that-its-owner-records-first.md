# A change inside a shared container is undone by a command that its owner records first

Status: Proposed 2026-12-22 (backlog #5785).

Decision-makers: the session of 2026-12-22. It takes over the database records of [testing ADR 0032](../../../testing/docs/adr/0032-a-database-records-itself-before-it-is-created-and-the-reaper-drops-only-the-databases-that-its-run-recorded.md).

A test process creates a database in a Postgres that it shares. When the process is killed, the database stays, because the container lives on. The reaper of `@zukhruf/testing` knows how to drop a database of Postgres, MySQL, MariaDB and SQL Server, so its script imports the code of those four.

## Decision

1. The owner records an undo step on the engine before it makes the change: a volume with the id of the container and the command.
2. The reaper runs the command in the container, and removes the step when the command succeeded or the container is gone.
3. The package reads no meaning in the command. A credential stays in the environment of the container; the command reads it there, so no label holds it.

## Considered Options

- **A kind for each database, as today.** Each new kind changes the reaper.
- **The step after the change.** A process that is killed between the two leaves the change.

## Consequences

- The command must succeed also when the change never happened, for example `dropdb --if-exists`.
- Anyone who can create a volume on the engine can give the reaper a command. That one can already run any container there.
