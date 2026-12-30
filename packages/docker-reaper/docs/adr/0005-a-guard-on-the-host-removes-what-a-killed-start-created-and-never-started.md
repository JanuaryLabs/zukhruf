# A guard on the host removes what a killed start created and never started

Status: Accepted 2026-12-30 (backlog #12024). Built.

Decision-makers: Ezz decided on 2026-12-30 that the guard runs in this package, for each repository that uses it, and not only in the tests of `@zukhruf/docker`. The ruling behind it is of 2026-11-18: the cleanup never depends on a later run.

The Engine API creates and starts a container in two calls. An owner that is killed between the two calls for its lease or its reaper leaves a container in the state `created`. `AutoRemove` does nothing for it, the kernel has no process to end, and no reaper runs yet. It stayed until a reaper of another owner ran on the engine.

## Decision

1. An owner starts a guard before its first container: a process of Node.js on the host, in a process group of its own, whose stdin is a pipe of the owner.
2. When the reaper has answered, the owner writes a byte and closes the pipe, and the guard ends. It then has done nothing, and has not loaded the Docker client.
3. When the pipe closes with no byte, the owner ended or its start failed. The guard removes the containers with the label of that start that are still `created`. It looks ten times in 51 s, because the engine can finish a create after its client is gone.
4. The guard is started with `node:child_process`. `@zukhruf/process` ends each process with its parent, and sends a process that outlives it there.

## Considered Options

- **Leave it to the next reaper, as before**, and as Testcontainers does for Ryuk. It breaks the ruling.
- **One container in place of a lease and a reaper.** The moment between create and start gets shorter and stays.
- **The guard only in the tests of `@zukhruf/docker`.** The other repositories keep the leftover.

## Consequences

- Each start of an owner costs one more process of Node.js: 0.05 s of CPU and 55 MB, until the reaper answered.
- What ends the guard too leaves the container as before: the end of the machine or of the container that both run in, or a SIGKILL of the whole tree of processes. The next reaper on the engine then removes it.
- A living owner that replaces a removed reaper starts no guard. A kill in that moment can leave the new reaper as `created`.
- The guard connects to the `host` of the owner's client. The `sshFlags` of `Docker.connect()` do not reach it.

## Confirmation

On devbox, 2026-12-30, on engines of their own (29.10.1 and 28.5.2), so that no other owner's reaper helps. Owners killed with SIGKILL 0 to 384 ms after their start began: 11 of 34 left a lease with no guard. With the built package, 0 of 30 owners killed at 0 to 580 ms left a container, and 0 of 10 runs of `packages/docker-tests` whose process group was killed at 0 to 108 ms after the first container. A test in `src/docker-owner.test.ts` holds back the answer of the first create and kills the owner there. It fails without the guard.
