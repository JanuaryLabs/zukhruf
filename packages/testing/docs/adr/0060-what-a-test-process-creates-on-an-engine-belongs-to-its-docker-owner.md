# What a test process creates on an engine belongs to its DockerOwner

Status: Accepted 2026-12-23 (backlog #5785). Built for the containers of `start()`, `serve()` and `run()`. The rest follows in steps, and stays on the reaper of the run until then.

Decision-makers: Ezz approved `@zukhruf/docker-reaper` on 2026-12-22, and decided on 2026-12-23 that all steps but the one of the shared servers go ahead, because he wants to see the test times before that one.

The reaper of this package ([ADR 0020](./0020-a-reaper-container-removes-a-runs-engine-objects-when-the-attach-that-holds-it-closes-and-recovery-keeps-the-local-records.md)) gives each call of the engine 10 s, and keeps its stopped container when a call takes longer. On 2026-12-23 devbox had 1,013 such containers. A list of all containers then took 3 s, and up to 72 s during a run, so more reapers reached the limit. After their removal it took 0.12 s.

## Decision

1. A test process has one `DockerOwner` of `@zukhruf/docker-reaper` for each engine, and makes a new one after a loss. Its containers have the label of the owner, `dev.zukhruf.docker-reaper.owner.v1`, in place of the run's label.
2. The testbed creates its containers with `firstProcess: true`. They stay after they stop, with their logs and their exit code, until disposal removes them, and the reaper of the owner removes them when the process ends first. A container in the namespace of a lease would end without a reaper, but it is gone at its exit, and its create makes nine requests in place of one.
3. When the process loses its connection to the engine while it lives, its containers go. Each later call on one of them rejects with an error whose `cause` is `LeaseLostError`. The reaper of the run took its hold again instead.
4. The testbed pulls each image that a create misses: that of the container, of the lease and of the reaper.

## Consequences

- Until the last step, a process can have two reapers: that of its owner, and that of its run for volumes, directories, records and shared servers.
- A database driver that is connected to a lost server sees only the end of its connection, not the reason.
