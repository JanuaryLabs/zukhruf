# A reaper has one owner, ends each step on its answer, and leaves the rest to the next reaper

Status: Accepted 2026-12-22 (backlog #5785), as part of the paper that Ezz approved for the build. Built.

Decision-makers: Ezz accepted on 2026-11-26 the paper of a reaper with no limit per call: one outer bound, a retry on the next event or after a growing pause, and a removal of orphans by every reaper. This record takes those decisions over and adds the restart policy. The other points come from the bugs of the reaper of `@zukhruf/testing`.

## Decision

1. A reaper waits for the end of the lease of its owner. What it read from the engine is true for one life of the daemon only, so a connection is open before each look ([docker-lease ADR 0005](../../../docker-lease/docs/adr/0005-the-owner-holds-its-lease-by-an-exec-because-an-engine-forgets-an-attach-at-its-restart.md), item 5). When that connection breaks, the reaper exits and the engine starts it again, because a mounted socket can belong to the daemon before. Then it looks again: a living owner means that only the connection broke, and it goes on waiting; else it removes the leases of its owner by their ids, and then the rest. It holds no lock and counts no holders, because an owner is one process.
2. No call has a time limit. A removal is done when the engine says that the object is gone. A removal that fails is tried again at the next event of the object, else after a pause that doubles. An event of a container that holds the object counts too, and no other event of the engine does. A reaper that tried again at any event made 106 tries for one volume in 9 s beside 55 containers that came and went; now it makes 4 (one run each, 2026-12-22).
3. The whole work of a reaper ends 10 minutes after its owner ended, with exit code 0, so that its restart policy does not start it again.
4. Beside its own work and after it, never in front of it, a reaper removes the orphans of the engine: what has the labels of an owner that has no living lease and no running reaper. Whether a lease lives is the rule of `@zukhruf/docker-lease` alone. The script of a reaper and of a keeper cannot import that package, so the package gives them its rule as a function of the shell, and no script writes its own. It lists the objects first and then looks for each owner, so an owner that starts in between is seen. Only the answer "not found" proves that an owner is gone. An error of the engine counts as a living owner. The label of an owner has the number of the protocol of the package in its key, so a reaper never judges an owner of a form that it does not know.
   - It tries an undo step of an orphan once, and keeps the step when that fails. Only the leftovers of its own owner make a reaper try again or stay. This replaces item 3 of [testing ADR 0032](../../../testing/docs/adr/0032-a-database-records-itself-before-it-is-created-and-the-reaper-drops-only-the-databases-that-its-run-recorded.md), where a reaper visits only the servers of its own run: a dead process has no later reaper of its own.
   - A running shared container or keeper and a lease that lives are never orphans, whatever labels they have. The lease of an owner that runs and does not live is an orphan: after a restart of the engine nothing else ends it. One that was created and never started is removed without force, a shared container only when its keeper is gone. No age is needed: `@zukhruf/docker-lease` takes a new container when its own is gone at the start.
   - A lease that runs with no exec goes by force only when an object or a reaper names it. An owner writes its id only once it holds the lease, but a lease that starts also runs for a moment with no exec: a loop that removed each such lease took 14 of 40 from owners that started (2 runs, 2026-12-22). So the lease of a dead owner that left nothing else stays after a restart of the engine.
   - An orphan never keeps a reaper: once the own work is done, the orphans get at most 10 s more. That bounds the reaper and not a call, because the engine finishes a removal whose client is gone. The owners come in a random order. Else one removal that hangs would be the first try of each reaper on the engine, keep each for 10 minutes and leave its stopped container, as 913 of them stayed on devbox until 2026-12-22.
   - A stopped reaper whose owner has no living lease is an orphan too. It goes once nothing of its owner is left.
5. Its restart policy is `on-failure:3`. A reaper that a restart of the engine killed starts again and finds its owner gone. A reaper that cannot reach its engine ends after three tries.
6. Before a reaper answers its owner, it proves through its mounted socket that it is on the engine that runs it. The owner tries `/var/run/docker.sock` first and then the socket of its client. It mounts the socket with `Mounts`, not `Binds`, which would make a folder at a missing path. The socket gives a reaper and a keeper all rights on the engine. When none fits, the call rejects with the result of each, and leaves no reaper. The owner gives no label and records no step before that answer.
7. It removes containers with their anonymous volumes, networks, volumes and images beside each other. What a container still uses fails, and goes at the end of that container (item 2). The undo steps run beside that, the steps of one container one after the other. Only a folder waits: a container can write to it, so it goes once no container of the owner is left. The removal of volumes never takes a step that did not run. Each object has a loop of its own, so a step that hangs or an object that fails costs only itself.
8. A reaper that removed all removes itself. One that left something of its owner, or got no answer to a list, keeps its stopped container. Its log names each object or call and the last answer of the engine.
9. Its container stops with SIGKILL and never removes objects because its engine stops. It does not carry the label that it removes by, but a label of its own that names its owner. When it does not start or answer, the error names the step and its time. Its program is not in its command, because each list of containers returns the command: a script in it once made that list 11.6 MB. It reads times from the clock of the engine.

## Considered Options

- **One reaper for the whole engine.** Its death or a difference between two versions touches every owner.
- **`unless-stopped`, as today.** 12 reapers whose socket was gone restarted about 8,040 times each in 21 hours (#9624).
- **A limit per call, as today and in Ryuk.** The result then depends on how fast the engine answers.

## Consequences

- When a person removes, stops or kills the reaper of a dead process through Docker, its objects stay until another owner on that engine starts a reaper. A reaper whose process died starts again by its restart policy.
- The policy brings a reaper back after a restart of the engine, although the docs of Docker say that `on-failure` does not. Two probes on Engine 29.10.1 did.

## To prove in the build

- How long a reaper watches for a late create. An engine finishes the create of a volume or a network after its client was cut: 17 of 20 volumes and 5 of 5 networks came within 200 ms on an idle engine, and 0 of 20 containers. So a reaper opens the events before its first look, and a look at the end is not enough on a slow engine. What comes after the end of a reaper is an orphan.
- The restart policy with the real reaper, not with a plain container. The policy and the self-removal on Podman and socktainer.
