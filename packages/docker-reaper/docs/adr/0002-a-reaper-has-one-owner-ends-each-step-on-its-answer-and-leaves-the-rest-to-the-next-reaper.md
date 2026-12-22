# A reaper has one owner, ends each step on its answer, and leaves the rest to the next reaper

Status: Proposed 2026-12-22 (backlog #5785).

Decision-makers: Ezz accepted on 2026-11-26 the paper of a reaper with no limit per call: one outer bound, a retry on the next event or after a growing pause, and a removal of orphans by every reaper. This record takes those decisions over and adds the restart policy.

## Decision

1. A reaper waits for the end of the lease of its owner. It holds no lock and counts no holders, because an owner is one process.
2. No call has a time limit. A removal is done when the engine says that the object is gone. A removal that fails is tried again at the next event of the object, else after a pause that doubles.
3. The whole work of a reaper ends 10 minutes after its owner ended.
4. Before and after its own work, a reaper removes the orphans of the engine: what has the labels of an owner that has no lease.
5. Its restart policy is `on-failure:3`. A reaper that a restart of the engine killed starts again and finds its owner gone. A reaper that cannot reach its engine ends after three tries.

## Considered Options

- **One reaper for the whole engine.** Its death or a difference between two versions touches every owner.
- **`unless-stopped`, as today.** 12 reapers whose socket was gone restarted about 8,040 times each in 21 hours (#9624).
- **A limit per call, as today and in Ryuk.** The result then depends on how fast the engine answers.

## Consequences

- When a reaper is killed, its objects stay until another owner on that engine starts a reaper.
