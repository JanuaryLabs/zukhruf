# A test process holds a process lease, and the global teardown keeps the shared servers of a version that has one

Superseded on 2026-12-23 (#5785) by [ADR 0060](./0060-what-a-test-process-creates-on-an-engine-belongs-to-its-docker-owner.md): a shared server ends with its last user, so nothing sweeps it, and the process lease and the sweep lease are gone. The order of the two leases lives on between a user and the keeper of a shared container ([ADR 0003 of `@zukhruf/docker-reaper`](../../../docker-reaper/docs/adr/0003-a-shared-container-has-a-keeper-that-ends-it-with-its-last-user.md), item 2).

Superseded in part on 2026-12-22 (#8564) for the code of a lease and for item 5. A process lease is `hold()` of [`@zukhruf/docker-lease`](../../../docker-lease/README.md), and `EngineLease` is gone. A sweep lease gets its name by a rename once it runs, so a container with that name runs or has ended, and no waiter gives a `created` one a time ([ADR 0002 of docker-lease](../../../docker-lease/docs/adr/0002-a-lease-gets-its-name-only-once-it-runs.md)). The shell of the reaper takes the sweep lease in the same way: it starts a container with no name of its own and with the label `dev.zukhruf.docker-lease`, waits until it runs, and renames it. When the engine refuses the name, the reaper waits for the end of the lease that has it, and renames its own container again, at most 3 times and 30 s. A test process waits with `released()`. The name is `zukhruf-testing-server-sweep-<fingerprint>`, a new one: the containers that an older version left under `zukhruf-testing-sweep-<fingerprint>` have no label of a lease, and would block the name for ever. While an engine still has users of a version before this one, a reaper of one version and a test process of the other do not see each other's sweep. The accepted limit: a server that is older than its TTL and has no process lease can be removed in the moment in which a process of the other version starts to use it, and that test fails once. A reaper that is killed between the create and the start of its sweep lease leaves a container with no name, and the next reaper removes it, as it removes a creator lease (ADR 0033, item 4). The order of the leases holds.

Amended on 2026-11-14 by [ADR 0020](./0020-a-reaper-container-removes-a-runs-engine-objects-when-the-attach-that-holds-it-closes-and-recovery-keeps-the-local-records.md), item 9: the reaper of a run takes the sweep lease and removes the expired shared servers, not the global teardown. The sweep lease is a `cat` container that a `docker run -i` of the reaper holds. Its 30 s wait, 3 tries and 5 s patience are inputs of the reaper.

Superseded in part on 2026-11-10 by [ADR 0019](./0019-a-shared-servers-name-comes-from-its-request-and-the-global-teardown-removes-it-after-a-ttl.md). A process lease and a sweep lease are for one shared server, by its fingerprint, not for a version. The global teardown sweeps only the shared servers that are older than a time to live (TTL) of 7 days. The order of the leases and the reasons below stay true. Item 6 is removed: this version does not see a server with no version label.

ADR 0012 made the global teardown remove the shared servers of each other version. Its premise was a version skew of zero: each consumer moves to the latest release, so no run of an older version uses an engine at the same time.

That premise is false. After each release, the consumers lock different releases for some time. On 2026-10-26, deepagents and this repository ran tests on one engine with different versions. The teardown of one run removed the Postgres server and the SQL Server server of the other run while its tests ran. Those tests failed (backlog #3128). ADR 0012 accepted this consequence. It also rejected the option "remove a server only when no other run is alive".

The teardown cannot see the test processes of another run. The other run can be in another repository, or on another machine that uses the same SSH engine. Thus the engine must show which versions have a live test process.

## Decision

1. **A lease is a container.** A lease runs `cat` (image `busybox:1.37.0`) with `OpenStdin`, `StdinOnce` and `AutoRemove`. Its holder attaches to its standard input before the start, and holds the attach. When the holder process exits for any reason, also on `SIGKILL`, the attach closes. Then `cat` reads the end of its input and exits, and the engine removes the container. The attach uses `ref: false` of `@zukhruf/docker`, so it does not keep the holder process running. The code is `EngineLease` in `src/docker/engine-lease.ts`. It is not exported.
2. **The process lease.** `reuse()` takes a process lease before it creates or finds a shared server. The lease has the labels `dev.zukhruf.testing.lease=process`, the version label with this version and, in a run, the run's label. One process has one process lease on each engine, because one process makes many testbeds (each database fixture makes its own). When the attach of the lease ends, the next `reuse()` takes a new one. Only `reuse()` takes a lease: a sweep removes only shared servers, and a run that does not use Docker must not call the engine (ADR 0012).
3. **The sweep lease.** For each other version V that has shared servers, the global teardown does these steps:
   1. It creates the sweep lease of V. Its name is `zukhruf-testing-sweep-<sha256 of V in hex>`. Its labels are `dev.zukhruf.testing.lease=sweep` and the version label V. When the name is taken, the teardown waits until that lease is gone, as a test process does (item 5), and tries again. It waits at most 30 s for each version. When the wait takes longer, or when three tries found the name taken, the teardown skips V: it keeps the servers of V and goes to the next version. The sweep of another teardown never makes this run fail. A later teardown removes the servers that stay.
   2. It lists the running containers with the labels `dev.zukhruf.testing.lease=process` and the version label V.
   3. When it finds one, it keeps the servers of V. When it finds none, it removes them, with force and with their anonymous volumes.
   4. It removes its sweep lease.
4. **The order in a test process.** `reuse()` takes its process lease first. Then it looks for the sweep lease of its own version. When the sweep lease exists, `reuse()` waits until the engine removes it. Then it creates or finds its server. A server that the sweep removed is created again.
5. **A sweep lease without a holder.** A teardown that is killed between the create and the start of its sweep lease leaves it `created`. The engine does not remove it, because `AutoRemove` removes a container only when it stops. A waiter removes a sweep lease that stays `created` for 5 s, or that exited. It removes it without force, so the engine lets only one of that removal and the start of the teardown succeed. When the removal wins, the start of the teardown fails, and that teardown tries again. A test process of V and each later teardown that sweeps V are waiters. Thus a later teardown removes the servers of V also when no process of V runs again. On a very slow engine, two teardowns can each remove the `created` lease of the other, until both skip V. Then V stays for a later teardown, which is safe.
6. A server with no version label is removed as before: its version is older than 0.3.43, and no process of it takes a lease. The versions 0.3.43 to 0.3.46 take no lease either, so a sweep removes their servers once.

The public API does not change.

## Why the order is safe

The test process and the teardown each publish their own lease first, and then read the lease of the other. This is the order of Dekker's algorithm for two processes.

Take a process lease of V and step 2 of a teardown that sweeps V:

- When the process lease exists before step 2, the teardown sees it and keeps the servers.
- When the process lease does not exist before step 2, the process created it after step 2, thus after step 1. Then the process looks for the sweep lease after step 1, and finds it. It waits until step 4, when the removal is done. Then it creates its server again.

In both cases, no teardown removes a server that a live process of V uses.

## Precedent

- Gray and Cheriton, "Leases: An Efficient Fault-Tolerant Mechanism for Distributed File Cache Consistency" (1989): a lease ends when its holder stops, without a message from the holder.
- Testcontainers holds its Ryuk session on an open socket. Ryuk removes the containers of a session when the socket closes.
- The `DockerEngineStore` of `@zukhruf/mutex` holds a claim in the same way: a `cat` container that ends with the attach of its holder. `EngineLease` is a copy of that code (`docs/copied-code.md`).
- Dekker's algorithm: each party sets its own flag before it reads the flag of the other.

## Considered Options

- **Keep ADR 0012 and require a skew of zero.** The incident shows that consumers on one engine do not move at the same time.
- **Keep the servers of each version that a run used in the last N days.** An index of the last use is bookkeeping, and a process that runs longer than N days still loses its server.
- **A lease for each run, not for each process.** The runner of a run does not use Docker, and a run that does not use Docker must not call the engine. A process lease exists only in a process that uses a shared server.

## Consequences

- Each test process that calls `reuse()` runs one more small container on each engine that it uses. A `busybox` image is pulled once on each engine.
- A teardown keeps the servers of a version while a test process of that version runs, also on another machine that uses the same SSH engine. The next teardown after that process ends removes them.
- A test process that calls `reuse()` while a teardown sweeps its version waits until that sweep ends. The wait lasts as long as the sweep: some engine calls, and the removal of the servers.
- The servers of a version older than this change have no lease, so a teardown removes them once, also while they are in use.
- The tests are in `src/scripts/docker-global-setup.integration.test.ts`: a live process of another version keeps its servers, a killed process loses its lease, a process waits for a sweep of its version, the sweep keeps the servers of a process that looks for the sweep lease, two teardowns sweep one version, and a `created` sweep lease that a killed teardown left does not stop a process or the next teardown.
