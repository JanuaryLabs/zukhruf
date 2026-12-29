# A Postgres server's data directory is an eighth of the engine's memory, and its memory limit grows by that disk

Tests changed on 2026-12-29 (#11961): the tests of the sizes are deleted, except two: a mount at another path keeps the default size and its `max_wal_size`, and a server takes more WAL than its disk holds.

Superseded in part on 2026-12-04 (#7036) for the memory limit. A Postgres container has no memory limit; the data directory and `max_wal_size` stay as this ADR decides ([ADR 0047](./0047-a-test-container-gets-no-memory-limit-cpu-weight-or-cpu-quota-from-the-testbed.md)).

Superseded in part on 2026-12-02 (#6893) for the memory limit and for the MySQL family. The memory limit also grows by 8 MiB for each connection, and MySQL and MariaDB size their data directory by the same rule ([ADR 0042](./0042-a-database-server-takes-the-connections-that-an-eighth-of-the-engines-memory-holds-and-sql-server-gets-the-memory-of-its-default-workers.md)).

Status: Accepted 2026-11-28 (backlog #6217). Ezz chose "From engine memory" in the dialog "How should @zukhruf/testing size a Postgres server's disk (tmpfs) and its memory limit?".

A Postgres server kept its data directory, WAL included, on a tmpfs of a fixed 512 MB (#4940). The mutex Postgres contract file with its suites at the same time created and dropped 54 test databases on one shared server. The tmpfs filled from 39 MB to 493 MB in 6 s, and Postgres logged `PANIC: could not write to file "pg_wal/xlogtemp.447": No space left on device` and restarted every backend: 0 of 54 tests passed. On an 8 GB tmpfs, 54 of 54 passed, with a peak of 684 MB on the disk. The server's CPU was not the limit: 3 % on average at the 1-CPU limit of the testbed, 4 % at 8 CPUs.

The pages of a tmpfs count in the memory limit of the container. The testbed gives each container 1 GiB (ADR 0013, item 4). Thus a larger tmpfs alone changes "No space left on device" into an OOM kill.

## Decision

1. Without a mount of `/var/lib/postgresql` in `tmpFs`, the fixture reads `MemTotal` from the engine (`GET /info`) once for each `Postgres` instance. The data directory gets an eighth of it, at least 512 MiB: about 7.5 GiB on a 64 GB engine, 2 GiB on a 16 GB engine and 512 MiB on an engine with less than 4 GiB.
2. `max_wal_size` stays a quarter of the disk (#4940).
3. The body sets `HostConfig.Memory` to the testbed's 1 GiB plus the size of the data directory. ADR 0013 lets a body set its own `Memory`, so the testbed does not change. A mount with no `size=`, or `size=0`, has no fixed disk, so the limit stays 1 GiB.
4. A `size=` that the caller gives in `tmpFs` works as before, and it raises the memory limit by the same rule.

A tmpfs takes memory only for the pages that are written. Thus the size is a limit, not a reservation: the 8 GB probe server used 119 MB.

## Considered Options

- **A fixed larger size, such as 4 GB.** It is too much for a 4 GB Docker Desktop and too little for a 64 GB engine that runs many files at once. The engine knows its memory.
- **A larger tmpfs and the same 1 GiB limit.** The disk then fills the memory limit, and the kernel kills the server.
- **Fewer tests at a time against one server.** The server had disk to spare in its memory and had idle CPU. The cap would hide the capacity of the engine.

## Consequences

- The size is part of the request, so the name of a shared server comes from the engine's memory (ADR 0019). Each engine gets new shared servers once, and the old ones go at their TTL.
- A test that needs the old 512 MB disk gives `tmpFs: { '/var/lib/postgresql': 'rw,size=512m' }`, as the test of WAL past the disk does.
- MySQL, MariaDB and SQL Server keep their own sizes until a load shows that they need the same rule.

## Confirmation

`src/databases/postgres.integration.test.ts`: a server without `tmpFs` gets an eighth of the engine's memory, a quarter of that as `max_wal_size`, and 1 GiB more memory than the disk. A sized mount raises the limit by its size, and a mount with no fixed size keeps 1 GiB. Two mutations, each run in memory only, were caught: the memory limit without the disk failed 3 tests, and a fixed 512 MiB failed 2.
