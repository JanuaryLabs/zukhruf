# A lease gets its name only once it runs

Status: Accepted 2026-12-22 (backlog #8564).

Decision-makers: the session of 2026-12-22, from the probe below and the owner's rule that a lifetime never ends by a timer (2026-11-18).

Today `@zukhruf/mutex` and `@zukhruf/testing` create the container with its name, attach, and start it. A process that is killed after the create leaves a container that has the name and never runs. A waiter cannot tell it from a container whose owner is about to start it. So a waiter gives it a time, 5 s in testing and one heartbeat in the mutex, and then removes it.

## Decision

1. The package creates the container with no name of the caller, attaches, and starts it. It reads the first byte of the container, so it knows that the lease runs.
2. Then it renames the container to the name. The engine lets one container have a name and answers 409 to the others. Thus a container with the name of a lease runs or has ended, and is never one that did not start.
3. A waiter waits for the end of the container that has the name (`wait` with the condition `not-running`), removes it when the engine did not, and renames its own container. No step waits for a time.
4. Each lease has the label `dev.zukhruf.docker-lease`. A container that has the name and not this label is no lease: each call rejects with `NameTakenError` and leaves it, so a waiter never removes the stopped container of somebody else.
5. `@zukhruf/docker` gets `container.rename(name)`.

## Considered Options

- **Create with the name, as today.** Each waiter needs a time limit, and a limit that is too short removes the container of a slow owner.
- **An age limit on a container that did not start.** The same timer in another place.

## Consequences

- Each waiter keeps one running container while it waits: 2.7 MiB and 5 processes, measured with `docker stats`. `tryAcquire()` looks for the name first and starts nothing when it is taken.
- A killed process can still leave a container that never started. It has no name of the caller, so it blocks nobody.
- The container of a waiter is older than the moment it gets the name. `DockerEngineStore` takes its fencing token from the create time of its claim ([mutex ADR 0028](../../../mutex/docs/adr/0028-a-docker-engine-token-is-the-higher-of-the-engine-time-and-the-ladder.md)), so its move to this package needs another engine time.

## Confirmation

Probes on devbox, 2026-12-22, Docker Engine 29.9.3, `busybox:1.37.0`. Six processes wanted one name, the first owner was killed with SIGKILL, and each of the others took five turns of 100 ms.

| Design             | Turns | Overlaps | Next owner after the kill | Median handover | Longest handover |
| ------------------ | ----- | -------- | ------------------------- | --------------- | ---------------- |
| Name at the create | 25    | 0        | 600 ms                    | 218 ms          | 597 ms           |
| Name by a rename   | 25    | 0        | 570 ms                    | 130 ms          | 221 ms           |

Each design ran once. A process killed between the create and the start left one container in the state `created`, and the name was free.
