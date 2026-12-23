# What a test process creates on an engine belongs to its DockerOwner

Status: Accepted 2026-12-23 (backlog #5785). Built.

Decision-makers: Ezz approved `@zukhruf/docker-reaper` on 2026-12-22, and decided on 2026-12-23 that all steps but the one of the shared servers go ahead, because he wanted to see the test times before that one. On the same day he saw the times below and decided that a shared server ends with its last user: "Yes, as measured (Recommended)".

Before this record, a reaper of this package removed what a test process left ([ADR 0020](./0020-a-reaper-container-removes-a-runs-engine-objects-when-the-attach-that-holds-it-closes-and-recovery-keeps-the-local-records.md)). It gave each call of the engine 10 s, and kept its stopped container when a call took longer. On 2026-12-23 devbox had 1,013 such containers. A list of all containers then took 3 s, and up to 72 s during a run, so more reapers reached the limit. After their removal it took 0.12 s.

## Decision

1. A test process has one `DockerOwner` of `@zukhruf/docker-reaper` for each engine, and makes a new one after a loss. Its containers have the label of the owner, `dev.zukhruf.docker-reaper.owner.v1`, in place of the run's label.
2. The testbed creates its containers with `firstProcess: true`. They stay after they stop, with their logs and their exit code, until disposal removes them, and the reaper of the owner removes them when the process ends first. A container in the namespace of a lease would end without a reaper, but it is gone at its exit, and its create makes nine requests in place of one.
3. When the process loses its connection to the engine while it lives, its containers go. Each later call on one of them rejects with an error whose `cause` is `LeaseLostError`. The reaper of the run took its hold again instead.
4. The testbed pulls each image that a create misses: that of the container, of the lease and of the reaper.
5. `directory()` records its folder with `DockerOwner.folder()` before it makes it. Its disposal removes the folder itself and then ends the step, because the disposal of the step starts a container (213 ms) to do the same. This replaces the pass of [ADR 0023](./0023-the-reaper-removes-the-runs-host-directories.md).
6. `database()` and `login()` record an undo step with `DockerOwner.undoIn()` in the container of the server, before they create. The command runs the client of the server's image, reads the password from the environment of the container, and succeeds when there is nothing to drop. The disposal drops as before and then ends the step; it never disposes the step, because SQL Server drops through mssql, since sqlcmd crashes at times (#6803, #7475). The login goes before its database, because the last step of a container runs first. This replaces the record volumes of [ADR 0032](./0032-a-database-records-itself-before-it-is-created-and-the-reaper-drops-only-the-databases-that-its-run-recorded.md) and the login record of [ADR 0054](./0054-a-sql-server-database-creates-a-login-with-no-permission-and-the-logins-disposal-ends-its-sessions-before-it-drops-it.md).
7. The name of a database is `test_` and 32 random hex characters. It holds no run id, because nothing reads an owner from it.
8. `volume()` and `defaults()` give the labels of the owner. `defaults()` resolves when the reaper of the owner answered. What has these labels goes with the process: containers, volumes, networks and images, where the reaper of the run removed only containers and volumes.
9. `reuse()` gets its server from `DockerOwner.reuse()`: a container in the namespace of a keeper, which ends it with its last user ([ADR 0003 of `@zukhruf/docker-reaper`](../../../docker-reaper/docs/adr/0003-a-shared-container-has-a-keeper-that-ends-it-with-its-last-user.md)). The processes that ask for the same request at the same time share one server. The request is the body with the published port. The testbed sorts its `Env`, and the order of the keys has no effect. This replaces the process lease and the sweep of [ADR 0014](./0014-a-test-process-holds-a-process-lease-and-the-global-teardown-keeps-the-shared-servers-of-a-version-that-has-one.md), and the fingerprint, the name and the TTL of [ADR 0019](./0019-a-shared-servers-name-comes-from-its-request-and-the-global-teardown-removes-it-after-a-ttl.md). `reuse()` has no `name` option.
10. A process uses a shared server until it exits, so the server runs on between two tests of the process. When the server or the owner is lost, the next `reuse()` begins another use.
11. The testbed attaches to a shared server before it starts it, so a server that exits before it is ready gives its exit code and output. It is removed, and tried again while start attempts are left ([ADR 0053](./0053-a-shared-server-can-take-more-than-one-start-attempt.md)).
12. The calls of a process for one request share the acquisition of the server. An abort of a caller's signal ends the wait of that caller only.

## Considered Options

- **An idle time for a shared server.** The server would stay for some time after its last user, so the next run starts warm. It needs a timer, and the memory stays in use for that time. It was the other option of Ezz's decision, and stays for later as an option of `@zukhruf/docker-reaper` (#7411).

## Consequences

- A run that overlaps with no other starts its shared servers cold. A Postgres template and the stock of SQL Server databases live as long as the server, so such a run makes them again.
- No shared server stays on the engine after its last user.
- The run of a test process, its id, its reaper and the hold of that reaper are gone.
- A list by the labels of `defaults()` also returns the leases of the process.
- A database driver that is connected to a server that is lost sees only a refused connection, not the reason.

## Confirmation

Measured on devbox on 2026-12-23, on the code before and after items 9 to 12. "Before" had warm servers of an earlier run. Each value is a median, with the range in parentheses.

| What                                                                 | Runs              | Before                | After                 |
| -------------------------------------------------------------------- | ----------------- | --------------------- | --------------------- |
| The suite of `testing`, without the two test files of the old reaper | 3                 | 83 s (76 to 90)       | 75 s (73 to 84)       |
| The suite of `sql`                                                   | 3                 | 14.5 s (14.0 to 23.8) | 17.7 s (17.4 to 25.7) |
| The suite of `schema-drift`                                          | 3                 | 20 s (16 to 26)       | 29 s (28 to 32)       |
| One Postgres test file, again and again                              | 4 before, 5 after | 2.0 s (1.9 to 2.2)    | 2.4 s (2.3 to 2.7)    |
| One SQL Server test file, again and again                            | 4 before, 5 after | 3.2 s (3.0 to 3.7)    | 8.8 s (6.5 to 10.8)   |
| Shared servers that stayed after the last run                        |                   | 6, with 6.0 GiB       | none                  |

The ranges of `testing` and `sql` overlap, so they show no clear difference. Those of `schema-drift` do not overlap.

In one of the three runs of `testing` after the change, two more SQL Servers started, 13 s and 17 s after the first. The cause is not known: a start attempt after an exit (ADR 0053), or a server that ended between two users.

The test "processes that reuse one configuration at the same time get one server, and a server ends with its last user" in `src/docker/testbed.integration.test.ts` proves item 9.
