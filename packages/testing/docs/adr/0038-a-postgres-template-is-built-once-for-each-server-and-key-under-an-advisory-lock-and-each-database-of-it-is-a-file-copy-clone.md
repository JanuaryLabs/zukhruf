# A Postgres template is built once for each server and key, under an advisory lock, and each `database()` of it is a FILE_COPY clone

Tests changed on 2026-12-29 (#11961): the tests of the flags of a template, of the WAL of a clone and of the records of a clone are deleted. The other tests that the Confirmation names stay.

Superseded in part on 2026-12-25 (#10023) for the commit of a template. The rename, `IS_TEMPLATE true` and the row of `zukhruf_testing_templates` are one transaction, and its `COMMIT` publishes the template. Before, the rename was its own commit, so a clone between it and the first `CREATE TABLE` of a server failed with 42P01, and a builder that died there left a template that no call could clone until a build of another key created the table. Of the forms of `ALTER DATABASE`, Postgres refuses only `SET TABLESPACE` in a transaction block ([ALTER DATABASE](https://www.postgresql.org/docs/18/sql-alterdatabase.html)).

Superseded in part on 2026-12-23 (#5785). The database of a build and each clone have an undo step of the `DockerOwner` of the process, in place of a database record. A template lives as long as its server, which ends with its last user, so a run that overlaps with no other builds it again ([ADR 0060](./0060-what-a-test-process-creates-on-an-engine-belongs-to-its-docker-owner.md)).

Superseded in part on 2026-11-30 (#6699) for the CPU of a shared server: it has no CPU quota now, only the lowest CPU weight, so concurrent clones use every idle CPU of the engine (16 clones at once took 0.27 s with no quota against 1.29 s under 1 CPU on devbox) ([ADR 0039](./0039-a-test-container-takes-the-lowest-cpu-weight-and-no-cpu-quota.md)).

Status: Accepted 2026-11-30 (backlog #5682).

Decision-makers: the zukhruf session of #5682 (0392a85c) decided from the evidence below. Ezz chose the shape of the API, a split that the evidence did not decide: "template() handle", over an option of `database()` and the `Migrator` interface of pgtestdb (AskUserQuestion, 2026-11-30).

`database()` of `Postgres` creates an empty database, so each host builds its schema again in each test database. Meddit runs 73 migration files, 25 MB of SQL: 6.5 s with no other load, 24-37 s while other tests run, and its CI failed on the 300 s test time limit three times in a row (#5682). Factory runs `prisma migrate deploy` in each test, on `postgres:17-alpine` (`apps/factory/api/src/testing/isolated-app.ts:19,32`). virtual-care has its own template harness: it clones `vc_template`, but it knows the template only by its name, so someone rebuilds it by hand after each migration (`packages/test/harness/src/infrastructure.ts:147-153`). These are three places with the same knowledge, so it moves into this package (root ADR 0001, rule 2).

A probe on the shape of the fixture's server (Postgres 18.7, a tmpfs of 2073 MiB, `max_wal_size=518MB`, 1 CPU, a template of 78 MB and 59 tables) measured the median time of one clone, one at a time and 16 at once, and the WAL of 16 clones (`~/.claude/scratch/pg-template-probe/`):

| Clone                                            | One at a time | 16 at once | WAL of 16 clones |
| ------------------------------------------------ | ------------- | ---------- | ---------------- |
| `STRATEGY WAL_LOG`, the default                  | 160 ms        | 3,776 ms   | 1,001 MB         |
| `STRATEGY FILE_COPY`, `file_copy_method = copy`  | 63 ms         | 1,099 ms   | 0 MB             |
| `STRATEGY FILE_COPY`, `file_copy_method = clone` | 29 ms         | 484 ms     | 0 MB             |

`file_copy_method` is new in Postgres 18, and its context is `user`, so the session that clones sets it. With `clone`, Postgres copies each file with `copy_file_range()` ([runtime-config-resource](https://www.postgresql.org/docs/18/runtime-config-resource.html)). A clone fails while a session is on its template: 55006, "source database is being accessed by other users" ([CREATE DATABASE](https://www.postgresql.org/docs/18/sql-createdatabase.html)).

## Decision

`template({ key, build })` of `Postgres` gives a `PostgresTemplate`, and each `database()` of it gives a clone of the template database, as a `PostgresDatabase`.

- The name of the template is `zukhruf_template_` and the first 32 hex digits of the SHA-256 hash of the key, the image and the user. A new key gives a new template, so a template is never stale, and nothing invalidates a template, as in pgtestdb and IntegreSQL.
- `database()` tries the clone first. When the template does not exist (3D000), it builds the template, then clones it. A session on the server's `postgres` database holds `pg_advisory_lock(hashtext('zukhruf_testing_templates:' || name))` during the build, then checks for the template again: a call that waited for the lock finds the template and clones it. Postgres releases the lock when the session ends, so a builder that dies frees it.
- The build creates a database through `createSharedDatabase`, so a database record of the run names it (ADR 0032), and calls `build` with its handle. Then the fixture ends the pools of the handle, sets `ALLOW_CONNECTIONS false`, ends each other session with `pg_terminate_backend(pid, 5000)`, renames the database to the name of the template, and sets `IS_TEMPLATE true`. The rename is the commit: before it, the reaper of the run drops the database of a builder that died; after it, the template is whole. Then `orphan()` removes the record and keeps the database: the server owns the template from then on, as the Orphan deletion policy of Kubernetes keeps a dependent. When `build` throws, the fixture drops the database, and `database()` rejects with the error of `build`.
- A clone runs `CREATE DATABASE … TEMPLATE … STRATEGY FILE_COPY` after `set_config('file_copy_method', 'clone', false)` in a `DO` block that ignores `undefined_object`, so Postgres 17 and older copy the files themselves. A clone is a database of the run like the others: `createSharedDatabase` records it, and the disposal drops it.
- The table `zukhruf_testing_templates (name, cloned_at)` of the server's `postgres` database holds the time of each template's last clone. After it publishes a template, the builder drops the templates cloned least recently, other than the new one, until the templates take at most a quarter of the data directory (`pg_database_size`). A server with no fixed disk drops none. A clone that runs holds its template, so the drop waits for it; a clone after the drop fails with 3D000, and its `database()` builds the template again.
- When `create` rejects, `createSharedDatabase` drops the database if it exists and removes the record, then rejects. Thus the first clone of a template, which fails with 3D000, leaves no record. This holds for each kind.

## Considered Options

- **An option of `database()`, `database({ template: { key, build } })`.** Each call repeats the key and the build, and `start()` would need its own options type to refuse a template. Ezz chose the handle.
- **The `Migrator { Hash(); Migrate() }` interface of pgtestdb.** `Hash()` is a function where a value is enough, and "migrate" is the wrong word for a template that only loads rows.
- **The default `WAL_LOG`.** It writes each block of the template to the WAL: 1,001 MB for 16 clones of 78 MB, on a disk of 2 GB. #6217 filled such a disk.
- **`@zukhruf/mutex` for the build lock.** The mutex depends on this package for its tests, so the dependency would make a cycle. Its Postgres store holds the same session-level advisory lock.
- **Build under the name of the template, with `datistemplate` as the commit, as pgtestdb does.** A builder that dies leaves a database under the name of the template that no record names, and only the next build of that key drops it. The rename leaves the database under the run's record until the commit.
- **A pool of clones made in advance, as IntegreSQL and the prefetching of Zonky do.** A clone takes about 30 ms, and each `database()` already pays about 1.6 s of engine round trips (#6620), so a pool saves nothing that a test sees, and it adds background state.
- **No eviction, as pgtestdb and IntegreSQL do, or eviction of the template that is cheapest to rebuild, as Zonky does.** A template stays on a shared server for up to 7 days (ADR 0019), and each change of the migrations makes a new one of 70-80 MB on a disk of 512 MiB to 2 GiB (#5665, #5243). Zonky's rule needs the build times of one process. The time of the last clone is on the server, so each process can read it.
- **A build in the global setup.** ADR 0017 rejected a prebuilt fixture: a shared server starts at the first call that needs it.
- **A promise in each handle, so that the calls of one process share one build.** The lock gives the same result, and no test or caller can see the difference: the reviewer of the tests found it an equivalent mutant. It was removed.

## Consequences

- A host builds its schema once for each server and key. The template stays for later runs on the same machine, until its server is removed or the template is dropped.
- A template takes disk space on the shared server, at most a quarter of the data directory in total.
- `start()` takes no template: a dedicated server would build it for each test.
- Other kinds have no template. Their mechanisms differ in kind: SQL Server would take a `BACKUP` once and a `RESTORE … WITH MOVE` for each clone (Zonky), MySQL and MariaDB have no native clone (Django pipes `mysqldump`), and SQLite copies the file. Each kind gets its own when a host needs it.
- Concurrent clones on one server are bound by its single CPU: 484 ms for 16 at once on 1 CPU, 64 ms on 4 CPUs (#6699).
- Meddit moves to templates after the release (meddit #5683).

## Confirmation

- `src/databases/postgres-template.integration.test.ts`: 12 tests, green through `nx run testing:test` (9.4 s). They cover a build that throws, a builder that is killed during its build, a build that leaves a session, the flags of a template, one build for two instances and for concurrent calls, eviction by the time of the last clone with three templates, a clone that writes less than 4 MiB of WAL, Postgres 17, isolation and the drop of a clone, the key, and the records of a clone.
- Mutation results, with the `mutate.mjs` of the write-test skill (mutants in memory): 19 of 20 mutations CAUGHT. Among them: the eviction order reversed and a budget of 0 (the eviction test), no drop of a failed build's database, no `pg_terminate_backend` (55006 at the rename), no `ALLOW_CONNECTIONS false`, no `IS_TEMPLATE true`, no recheck after the lock and no lock (the second build fails with 42P04), `STRATEGY WAL_LOG` (44,073,160 bytes of WAL for one clone), no `EXCEPTION` in the `DO` block (42704 on Postgres 17), a clone without `TEMPLATE`, no drop at the disposal of a clone, a name without the key, a random name, no `orphan()`, no drop of a rejected create, and a build under the name of the template that publishes a half-built database (the killed builder). The one that survived removes `set_config('file_copy_method', 'clone')`: clone and copy differ only in time, which the probe measured, and no test measures time.
- Probe of the Postgres behaviors (Postgres 18.7 and 17.12): `ALLOW_CONNECTIONS false` with open sessions works and refuses a new session (55000); `RENAME` right after `pg_terminate_backend(pid, 5000)` works; `IS_TEMPLATE` after the rename works; a missing template gives 3D000 for `ALTER DATABASE` and for `CREATE DATABASE … TEMPLATE`; in 6 races of 8 clones against a drop of their template, each clone was made or failed with 3D000 (`~/.claude/scratch/pg-template-probe/s0-pg18.json`, `s0-pg17.json`).
- pgtestdb: the `Migrator` interface ([testdb.go#L99-L116](https://github.com/peterldowns/pgtestdb/blob/d39d3dc2ee55c99345b24611a5eeae43459414a5/testdb.go#L99-L116)), the build under the lock with `datistemplate` set last ([testdb.go#L384-L436](https://github.com/peterldowns/pgtestdb/blob/d39d3dc2ee55c99345b24611a5eeae43459414a5/testdb.go#L384-L436)), and `pg_advisory_lock` on a pinned session ([sessionlock.go#L24-L56](https://github.com/peterldowns/pgtestdb/blob/d39d3dc2ee55c99345b24611a5eeae43459414a5/internal/sessionlock/sessionlock.go#L24-L56)).
- Zonky: the longest cached prefix of the preparers and the eviction of the template cheapest to rebuild ([TemplatingDatabaseProvider.java#L80-L188](https://github.com/zonkyio/embedded-database-spring-test/blob/32f98183b63baf423e5c079a099441622e91eb45/embedded-database-spring-test/src/main/java/io/zonky/test/db/provider/common/TemplatingDatabaseProvider.java#L80-L188)).
- IntegreSQL: a pool of test databases for each template hash ([manager_config.go#L63-L70](https://github.com/allaboutapps/integresql/blob/9e395cd7cbc7a0edf40c8d6348f0c0d215c6f7a0/pkg/manager/manager_config.go#L63-L70)).
