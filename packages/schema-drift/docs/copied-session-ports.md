# The session ports copied in this package

The Postgres and SQL Server paths take `PostgresQueryable` and `SqlServerQueryable` of `@zukhruf/sql` since #6882, so this package copies no session port. The type of the options of `drift`, `check` and `apply` stays a copy of `@zukhruf/checkpoint`'s. A change to one copy is made in each copy, and the commit names each file.

| Copy                                                                             | Source                                                              | What changed                                                  | Backlog |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------- | ------- |
| `SignalOption` in `packages/schema-drift/src/postgres/postgres-declaration.ts`   | `SignalOption` in `packages/checkpoint/src/checkpoint.ts` (line 71) | Nothing.                                                      | #7841   |
| `SignalOption` in `packages/schema-drift/src/sqlserver/sqlserver-declaration.ts` | `SignalOption` in `packages/checkpoint/src/checkpoint.ts` (line 71) | Nothing. The Postgres path of this package has the same copy. | #7841   |
