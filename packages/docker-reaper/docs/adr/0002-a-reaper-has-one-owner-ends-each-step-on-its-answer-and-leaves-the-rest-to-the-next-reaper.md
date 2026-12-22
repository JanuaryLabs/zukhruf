# A reaper has one owner, ends each step on its answer, and leaves the rest to the next reaper

Status: Accepted 2026-12-22 (backlog #5785), as part of the paper that Ezz approved for the build. Not built.

Decision-makers: Ezz accepted on 2026-11-26 the paper of a reaper with no limit per call: one outer bound, a retry on the next event or after a growing pause, and a removal of orphans by every reaper. This record takes those decisions over and adds the restart policy. The other points come from the bugs of the reaper of `@zukhruf/testing`.

## Decision

1. A reaper waits for the end of the lease of its owner. It holds no lock and counts no holders, because an owner is one process.
2. No call has a time limit. A removal is done when the engine says that the object is gone. A removal that fails is tried again at the next event of the object, else after a pause that doubles.
3. The whole work of a reaper ends 10 minutes after its owner ended, with exit code 0, so that its restart policy does not start it again.
4. Beside its own work and after it, never in front of it, a reaper removes the orphans of the engine: what has the labels of an owner that has no lease and no running reaper. It lists the objects first and then looks for each owner, so an owner that starts in between is seen. Only the answer "not found" proves that an owner is gone. An error of the engine counts as a living owner. It runs the undo steps of an orphan, and never removes one that did not run. A shared container, a keeper and a running lease are never orphans, whatever labels they have.
5. Its restart policy is `on-failure:3`. A reaper that a restart of the engine killed starts again and finds its owner gone. A reaper that cannot reach its engine ends after three tries.
6. Before a reaper answers its owner, it proves through its mounted socket that it is on the engine that runs it. The owner tries the socket of its client and `/var/run/docker.sock`. When none fits, the call rejects with the result of each, and leaves no reaper. The owner gives no label and records no step before that answer.
7. It removes containers with their anonymous volumes, then folders, networks, volumes and images. The undo steps run beside that, the steps of one container one after the other. So a step that hangs or a kind that fails costs only itself.
8. A reaper that removed all removes itself. One that left something keeps its stopped container, whose log names each object and the last answer of the engine. The reaper that removes the leftovers removes that container.
9. Its container stops with SIGKILL and never removes objects because its engine stops. It does not carry the label that it removes by, but a label of its own that names its owner. When it does not start or answer, the error names the step and its time. Its program is not in its command, because each list of containers returns the command: a script in it once made that list 11.6 MB. It reads times from the clock of the engine.

## Considered Options

- **One reaper for the whole engine.** Its death or a difference between two versions touches every owner.
- **`unless-stopped`, as today.** 12 reapers whose socket was gone restarted about 8,040 times each in 21 hours (#9624).
- **A limit per call, as today and in Ryuk.** The result then depends on how fast the engine answers.

## Consequences

- When a person removes a reaper by hand before it worked, its objects stay until another owner on that engine starts a reaper. A reaper that was killed starts again by its restart policy.
- The policy brings a reaper back after a restart of the engine, although the docs of Docker say that `on-failure` does not. Two probes on Engine 29.10.1 did.

## To prove in the build

- A create that the engine finishes after its owner was killed. Today five passes, 1 s apart, look for it, and 30 probe runs never needed one. The build finds out whether the engine still creates after the connection closed, and which event says so.
- The restart policy with the real reaper, not with a plain container. The policy and the self-removal on Podman and socktainer.
- A lease or a reaper that was created and never started. A reaper removes it without force. The age is open: 5 s in `@zukhruf/testing` and 30 s in the copy of `@zukhruf/docker` today. No age is needed when `@zukhruf/docker-lease` takes a new container after its start finds the first one gone.
