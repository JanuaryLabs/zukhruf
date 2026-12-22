# The kernel ends the containers of an owner, and a reaper removes only the rest

Status: Proposed 2026-12-22 (backlog #5785).

Decision-makers: the session of 2026-12-22, from the probes below. The owner ruled on 2026-11-18 that a lifetime ends when a connection closes, never by a timer.

Today each test process has a reaper: a container with the Docker CLI that lists and removes the objects of the process. Under load its calls are slow. On 2026-12-22, 907 of 913 stopped reapers on devbox had a call that hit the limit of 10 s, and 23 tests of one gate failed for that reason.

When the first process of a process namespace ends, the kernel kills each process in it. An owner has a lease, a container whose first process ends with the owner (`@zukhruf/docker-lease`).

## Decision

1. A container of an owner runs in the process namespace of the owner's lease (`PidMode: container:<lease>`) and has `AutoRemove`. Its end needs no reaper and no request.
2. A container whose image must be the first process of its namespace takes `firstProcess: true`, and the reaper removes it.
3. An owner starts a reaper only when it needs one: for labels, or for an undo step.

## Considered Options

- **A reaper for every container, as today and as Ryuk of Testcontainers does.** Each end is a set of requests to an engine that can be slow at that moment.
- **The shared namespace with no way out.** Images with s6 or systemd do not start in it.
- **The shared namespace only when the caller asks.** The default would keep the reaper busy. Kubernetes and Podman have it off by default, because containers of different trust share a pod; the containers of one test process have one trust.

## Consequences

- Containers of one owner see each other's processes. The README says what one can do to another.
- A test that needs separate namespaces, such as the file store tests of `@zukhruf/mutex`, uses `firstProcess: true`.

## Confirmation

Postgres, SQL Server, MySQL, MariaDB, ClickHouse and Docker in Docker, 3 runs each on devbox: gone 150 to 287 ms after a SIGKILL of the owner. 12 owners killed during 20 starts left nothing. Not probed: a restart of the engine in this mode, images with s6 and systemd, the whole suite of `@zukhruf/testing`, Docker Desktop. The first step of the build proves them.
