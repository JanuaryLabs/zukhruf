# Code copied in this package

This package keeps code that another place also has. Each copy is listed here with its source and what changed, so that a fix in one copy goes into each copy, and the commit names all of them.

| Copy                                                                                                              | Source                                                              | What changed                                                                                                          | Backlog |
| ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------- |
| `sha256OfJson`, `digest`, `checkpointId`, `groupId` and `streamId` in `src/postgres/postgres-checkpoint-store.ts` | The same functions in `src/sqlserver/sqlserver-checkpoint-store.ts` | Nothing in the code. The Postgres copy explains in its comment why the hash is of the JSON text, not of the raw text. | #6507   |

The two SQL stores key each row by the SHA-256 of the JSON text of its names, because an entry of the engine's index has a size limit ([ADR 0011](./adr/0011-the-package-has-a-memory-store-and-stores-for-sqlite-postgres-and-sql-server-and-a-host-can-write-its-own.md)). The functions move into one module of the package when a third store keys its rows the same way (#6507).
