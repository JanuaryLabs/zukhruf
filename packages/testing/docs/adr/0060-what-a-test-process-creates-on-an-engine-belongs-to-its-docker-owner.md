# What a test process creates on an engine belongs to its DockerOwner

Status: Accepted 2026-12-23 (backlog #5785). Built for all but the shared servers, which stay on the reaper of the run.

Decision-makers: Ezz approved `@zukhruf/docker-reaper` on 2026-12-22, and decided on 2026-12-23 that all steps but the one of the shared servers go ahead, because he wants to see the test times before that one.

The reaper of this package ([ADR 0020](./0020-a-reaper-container-removes-a-runs-engine-objects-when-the-attach-that-holds-it-closes-and-recovery-keeps-the-local-records.md)) gives each call of the engine 10 s, and keeps its stopped container when a call takes longer. On 2026-12-23 devbox had 1,013 such containers. A list of all containers then took 3 s, and up to 72 s during a run, so more reapers reached the limit. After their removal it took 0.12 s.

## Decision

1. A test process has one `DockerOwner` of `@zukhruf/docker-reaper` for each engine, and makes a new one after a loss. Its containers have the label of the owner, `dev.zukhruf.docker-reaper.owner.v1`, in place of the run's label.
2. The testbed creates its containers with `firstProcess: true`. They stay after they stop, with their logs and their exit code, until disposal removes them, and the reaper of the owner removes them when the process ends first. A container in the namespace of a lease would end without a reaper, but it is gone at its exit, and its create makes nine requests in place of one.
3. When the process loses its connection to the engine while it lives, its containers go. Each later call on one of them rejects with an error whose `cause` is `LeaseLostError`. The reaper of the run took its hold again instead.
4. The testbed pulls each image that a create misses: that of the container, of the lease and of the reaper.
5. `directory()` records its folder with `DockerOwner.folder()` before it makes it. Its disposal removes the folder itself and then ends the step, because the disposal of the step starts a container (213 ms) to do the same. This replaces the pass of [ADR 0023](./0023-the-reaper-removes-the-runs-host-directories.md).
6. `database()` and `login()` record an undo step with `DockerOwner.undoIn()` in the container of the server, before they create. The command runs the client of the server's image, reads the password from the environment of the container, and succeeds when there is nothing to drop. The disposal drops as before and then ends the step; it never disposes the step, because SQL Server drops through mssql, since sqlcmd crashes at times (#6803, #7475). The login goes before its database, because the last step of a container runs first. This replaces the record volumes of [ADR 0032](./0032-a-database-records-itself-before-it-is-created-and-the-reaper-drops-only-the-databases-that-its-run-recorded.md) and the login record of [ADR 0054](./0054-a-sql-server-database-creates-a-login-with-no-permission-and-the-logins-disposal-ends-its-sessions-before-it-drops-it.md).
7. The name of a database is `test_` and 32 random hex characters. It holds no run id, because nothing reads an owner from it.
8. `volume()` and `defaults()` give the labels of the owner. `defaults()` resolves when the reaper of the owner answered. What has these labels goes with the process: containers, volumes, networks and images, where the reaper of the run removed only containers and volumes.

## Consequences

- Until the last step, a process can have two reapers: that of its owner, and that of its run, when it uses a shared server.
- A list by the labels of `defaults()` also returns the leases of the process.
- A database driver that is connected to a lost server sees only the end of its connection, not the reason.
