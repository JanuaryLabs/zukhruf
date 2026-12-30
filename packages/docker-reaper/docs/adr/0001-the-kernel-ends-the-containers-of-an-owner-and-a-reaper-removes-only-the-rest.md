# The kernel ends the containers of an owner, and a reaper removes only the rest

Superseded in part on 2026-12-30 (#12024) for a container that never started (Consequences): the reaper removes it once the reaper runs, and before that the guard of [ADR 0005](./0005-a-guard-on-the-host-removes-what-a-killed-start-created-and-never-started.md) does.

Status: Accepted 2026-12-22 (backlog #5785). `DockerOwner.container()` is built: items 1 and 5, `firstProcess` of item 2, and `signal` with `LeaseLostError` of item 4. So is the reaper of items 2 to 4, which starts with the owner and removes what it left. A new reaper for a living owner (item 3) is built too.

Decision-makers: the session of 2026-12-22, from the probes below. Ezz decided on 2026-12-22 that containers of one process do not see each other ("keep it strict"), that a live process may lose its objects when its connection is cut ("Yes, fail with the reason"), and that `container()` returns the created container. The owner ruled on 2026-11-18 that a lifetime ends when a connection closes, never by a timer.

Today each test process has a reaper: a container with the Docker CLI that lists and removes the objects of the process. Under load its calls are slow. On 2026-12-22, 907 of 913 stopped reapers on devbox had a call that hit the limit of 10 s, and 23 tests of one gate failed for that reason.

When the first process of a process namespace ends, the kernel kills each process in it. A lease is a container whose first process ends with the process that holds it (`@zukhruf/docker-lease`).

## Decision

1. Each container of an owner has a lease of its own. It runs in the process namespace of that lease (`PidMode: container:<lease>`) and has `AutoRemove`. Its end needs no reaper and no request, and it sees no other container. `container()` creates it and gives an object that owns container and lease, so the lease ends when the container ends or is disposed, and not only with the process.
2. A container whose image must be the first process of its namespace, or that stops and starts again, takes `firstProcess: true`. It has no `AutoRemove`, and the reaper removes it.
3. Each owner has a reaper from its first use, before the call resolves. When the reaper of a living owner is removed, or ends in a way that its restart policy does not repair, the owner starts a new one. It starts with the socket that worked. After three failures in a row, with a pause that doubles, the owner ends with the reason. A reaper that ends less than 10 s after its answer is a failure too, as Docker counts a start for its restart policies; else one that answers and ends at once would get successors for ever.
4. When the lease of the owner ends, the owner ends, also when the process lives. Its containers end, the reaper removes the rest, `signal` aborts with the reason, and each later call rejects with `LeaseLostError`. The process needs a new owner. After a restart of the daemon with `live-restore` no lease ends by itself (proven in 4 of 4 cases). So the reaper of the owner removes the leases of its owner by their ids, and the kernel then ends the containers. A living owner removes them too ([docker-lease ADR 0005](../../../docker-lease/docs/adr/0005-the-owner-holds-its-lease-by-an-exec-because-an-engine-forgets-an-attach-at-its-restart.md)).
5. When only the lease of one container ends, that container ends, and the `signal` of its object aborts. The end of the container and the end of the lease reach the process in no promised order. So when the container is gone, the object asks `lease.isHeld()`: a lease that is held means that the program ended by itself, and one that is not held is a loss. The engine promises no order for that answer either: it was right in 490 of 490 probes on devbox (2026-12-22).

## Considered Options

- **Keep the objects of a live process whose connection was cut, as today** ([testing ADR 0022](https://github.com/JanuaryLabs/zukhruf/blob/705926f4d0c1f793cd61012de3be677f74182dcb/packages/testing/docs/adr/0022-a-reaper-starts-again-after-a-restart-of-its-engine-and-removes-itself-at-its-end.md)). The reaper must then end the containers with requests again, and wait for some time to tell a cut from a death.
- **A reaper for every container, as today and as Ryuk of Testcontainers does.** Each end is a set of requests to an engine that can be slow at that moment.
- **One lease for all containers of the owner.** One lease container less for each container, and 10 Postgres started in 173 to 209 ms in place of 279 to 307 ms. But one container can then signal another and read its environment. Ezz refused it as the default.
- **The namespace of a lease with no way out.** Images with s6 or systemd do not start in it.
- **The namespace of a lease only when the caller asks.** The default would keep the reaper busy. Kubernetes and Podman share a namespace only on request, because containers of different trust share a pod. Here a container shares it with its lease alone.
- **A reaper only for an owner that needs labels, a step or a folder.** It saves about 0.3 s for each process. But a process that is killed between a create and a start then leaves a container until somebody runs again, and Ezz ruled on 2026-11-18 that the cleanup never depends on a later run.

## Consequences

- What a process still creates with the labels of an owner that ended stays until a reaper of another owner runs.
- Each container costs one more small container: 2.7 MiB, and about 10 MiB for its shim on the host.
- `AutoRemove` takes the output and the exit code of a container with it. A caller that needs them attaches before the start, as `DockerTestbed` does today.
- The process of a container is not process 1. `docker stop` ends a program with no SIGTERM handler at once, and `HostConfig.Init` has no effect.
- A container that its owner created and never started has nothing that ends it. The reaper of the owner removes it.

## Confirmation

Postgres, SQL Server, MySQL, MariaDB, ClickHouse and Docker in Docker, 3 runs each on devbox: gone 150 to 287 ms after a SIGKILL of the owner. 12 owners killed during 20 starts left nothing. These ran with one lease for all containers. With a lease for each container, 10 Postgres at once, 2 runs: each saw its own 9 processes, and all were gone 1.2 s after the SIGKILL. Over ssh:// (one run each): both the lease and the container were gone 203 ms after a SIGKILL of the owner, and 153 ms after the SSH server was killed, which the owner was told. After a restart of the engine with `live-restore` they stay, as item 4 says. Not probed: images with s6 and systemd, the whole suite of `@zukhruf/testing`, Docker Desktop, Windows, Podman, a rootless engine and one with user namespaces. The first step of the build proves them.

## When a connection is cut

On a local socket only a restart of the engine cuts a connection. It ends the containers in each design, except with `live-restore`, which the engine of devbox has. There the owner is told at once, in 4 of 4 probes of 2026-12-22, and the containers run until the reaper or the owner removes their leases. Over ssh:// a lost connection does it too.
