# A SQL Server database creates a login with no permission, and the login's disposal ends its sessions before it drops it

Tests changed on 2026-12-29 (#11961): the test of two logins of one database is deleted. The other tests that the Confirmation names stay.

Changed on 2026-12-24 (#9678) for the disposal: a user that SQL Server refuses to drop stays in the database, and the disposal still drops the login. SQL Server refuses it when the user owns a schema or a full-text catalog (15138), a role (15421) or a table (15183), gave a grant (15284), or is what a procedure runs as (15136). Before, the disposal rejected with that error and left the login. An app that runs as `db_owner` and creates its schema is such a user. The drop of the database takes the user with it. The other choice, to give what the user owns to `dbo` first, has one statement for each kind of thing that a user can own, and it changes the database that a test may still read.

Superseded in part on 2026-12-23 (#5785) for the login record: a login has an undo step of the `DockerOwner` of its process. The reaper of that process drops the login when the process ended first ([ADR 0060](./0060-what-a-test-process-creates-on-an-engine-belongs-to-its-docker-owner.md)).

Amended on 2026-12-11 (#7869): a test process that dies before the disposal no longer leaves its login on the shared server. `login()` of a database of `database()` writes a login record before `CREATE LOGIN`, and the reaper of the run drops each login that its run recorded, with the statements of the disposal, before it drops the run's databases (ADR 0032, amended on the same day). The disposal removes the record after it drops the login. The consequence "a test process that dies before the disposal leaves its login on the shared server" no longer holds. A login of a dedicated server of `start()` writes no record: the reaper removes the server, and the login with it. Logins keep parity with database records: a login whose drop by the reaper of its run failed keeps its record for the next reaper of that run, else it stays until the TTL of its server, as a database does. Both record kinds share that gap, backlog #7876; no lease-based expiry is built for logins alone.

Status: Accepted 2026-12-10 (backlog #7836, plan step 5d).

Decision-makers: Ezz decided the API on 2026-12-10 ("login(), test grants"): `await using login = await database.login()` gives `{ user, password, config }`, the login has no permission, and the test runs its own GRANTs. The order of the statements of the disposal was chosen by the session of plan step 5d from the tests below.

Four tests wrote the same SQL Server login by hand, to prove that a user with only some grants can use a store or a source: `CREATE LOGIN … CHECK_POLICY = OFF`, `CREATE USER … FOR LOGIN`, the GRANTs, then the drop of the user and the login. One copy is in `@zukhruf/mutex` (`sqlserver-store.test.ts`), three in elt (elt #2893). The copies had drifted: one KILLed the login's sessions before DROP LOGIN, one waited up to 5 s for them to end, and one did neither, so its DROP LOGIN could fail with 15434 ("Could not drop login as the user is currently logged in"). A login belongs to the server, not to the database of the test, so the drop of the database does not take it with it.

Testcontainers has no login fixture. EF Core's `SqlServerTestStore` runs its own logins.

## Decision

`SqlServerDatabase.login(cancel?)` creates a login of the server and a user of the same name in the handle's database, and gives a `SqlServerLogin`:

```ts
interface SqlServerLogin extends AsyncDisposable {
  readonly user: string; // the name of the login and of its user
  readonly password: string;
  readonly config: SqlServerConfig; // the database's config, with the login's user and password
}
```

- **The name and the password are new for each call.** The name is `zukhruf_login_` and a UUID without dashes; the password is a UUID. Two logins of one database are two logins.
- **The login takes CHECK_POLICY = OFF.** The password policy of the server is not the test's. A test needs no password rule.
- **The user has no permission.** The test grants what it needs over a connection of the database's `config`, with `quoteIdentifier(login.user)` of `@zukhruf/sql`. The fixture has no grants option: a GRANT is the test's own statement, and SQL Server's syntax already says it.
- **The create is one transaction.** `CREATE LOGIN` and `CREATE USER` run under `SET XACT_ABORT ON` in one transaction on master, so a create that fails leaves neither. The caller's signal cancels the batch (ADR 0045).
- **The disposal ends the sessions first.** On master, it disables the login, so no new session of it starts, KILLs each session of the login once, and waits until `sys.dm_exec_sessions` shows none: KILL marks a session, and the server removes it after. A session that ended between the read and its KILL fails the KILL with 6106, which the disposal expects. Then it drops the user, when the database still exists, and the login. A login that no longer exists needs no drop, so a second disposal does nothing.
- **Both orders of disposal work.** Declared after its database, a login is disposed first, and the database's drop follows. When the database goes first, its drop (`SET SINGLE_USER WITH ROLLBACK IMMEDIATE`, then `DROP DATABASE`) ends the login's sessions in it and takes the user with it; the login's disposal then kills nothing, skips the user and drops the login.
- **A server that is gone took its logins with it.** The disposal runs as the drop of a database does: a server that is gone or stopped resolves it, a paused one rejects it (ADR 0032).
- **It reaches SQL Server through `mssql`,** as the rest of the fixture does. `@zukhruf/testing` cannot import `@zukhruf/sql`: the tests of `@zukhruf/sql` use this package, so that import would make a cycle in Nx's task graph.

## Considered Options

- **A grants option, such as `login({ grants: ['SELECT ON dbo.item'] })`.** Ezz ruled it out: it repeats SQL Server's GRANT syntax in an option that the fixture would have to parse or splice, and a test that needs a role or a schema grant would need the option to grow.
- **A contained database user (`CREATE USER … WITH PASSWORD`).** It goes with the database's drop and needs no login. It needs `contained database authentication` on the server and `CONTAINMENT = PARTIAL` on each database, two settings that the fixture would turn on only for its tests, and Ezz decided a server login with a user.
- **KILL, then DROP LOGIN at once, as the mutex copy did.** A KILL marks the session and the server removes it after, and a pool of the test that is still open can log in again between the KILL and the DROP. Disabling the login and waiting for the sessions closes both gaps.
- **Retry DROP LOGIN on 15434 for up to 5 s, as an elt copy did.** The wait reads the fact that the drop needs, no session of the login, and needs no time limit of its own: an idle session ends at its KILL.

## Consequences

- A test that needs a user with only some permissions writes its GRANTs and nothing else; the four copies go.
- The disposal waits as long as a killed session takes to end, with no time limit of its own: a session that rolls back a large transaction holds it for its rollback.
- A test process that dies before the disposal leaves its login on the shared server. The reaper drops the run's databases, with their users, but no login; the login goes with the server.

## Confirmation

- Tests: `src/databases/sqlserver-login.integration.test.ts`: a login connects with its `config` as itself, a SELECT that the test granted works, and one that it did not grant fails with 229; the disposal of a login with a live session leaves no session, no login and no user; two logins of one database are different and each connects as itself; the drop of a database with a live session of its login works, and the login's disposal after it leaves no login. `@zukhruf/mutex`'s `sqlserver-store.test.ts` grants the login of `database.login()` what the store needs, and the store opens and acquires.
- Mutation results, with the `mutate.mjs` of the write-test skill: 7 of 8 CAUGHT (the user made a member of `db_datareader`, the config of sa, one name for every login, the user dropped in a database that is gone, no DROP USER, no DROP LOGIN, a second disposal that drops again). Without the KILL, the disposal waits for the session to end, and the test times out: before the test held its session open, mssql's pool closed the idle session after 30 s and the mutant passed.
- A user that SQL Server refuses to drop (#9678), on 2026-12-24: the numbers are those that a SQL Server 2025 gave for each case, and `DROP LOGIN` worked in each. The five cases of `sqlserver-login.integration.test.ts` failed before the change with these errors.
