# A shared container has a keeper that ends it when nobody used it for a time

Status: Proposed 2026-12-22 (backlog #5785, #6796, #7411, #7394).

Decision-makers: Ezz decided on 2026-12-22 that this paper also covers a shared server that nobody uses. The idle time is his to set; 15 minutes is proposed.

A shared server goes today when it is older than one day, nobody uses it, and the reaper of a later run looks. With no later run it stays. On 2026-12-06 about 128 such containers held about 52 GiB on devbox, and the machine froze for 3 hours.

## Decision

1. A shared container runs in the process namespace of its keeper, so the end of the keeper, for any reason, ends it.
2. Each user holds a lease that names the shared container. The keeper lists the running leases, and lists them again at each event of a lease. An event only says "look again"; the list is the truth.
3. When there is no lease for the idle time, the keeper gives up its name, lists once more, and ends when there is still none. A new user cannot find it by its name any more and starts another keeper.
4. The caller gives the idle time. The package has no default.

## Considered Options

- **An age, as today.** It says nothing about use.
- **One reaper for all shared containers.** When it dies, every shared container stays.
- **The container ends itself.** It needs the help of each image.
- **A sidecar in the namespace of the container.** A sidecar that is killed leaves the container.

## Consequences

- The idle time is a timer, but no lifetime of an owned object depends on it: it is the age of a cache that nobody owns.
- A keeper that finds a user after it gave up its name stays until that user ends. For that time there can be two containers of one kind.
- After a restart of the engine, keeper and container are both gone.

## Confirmation

A probe with an idle time of 2 s held the moment of the end open for 0.5 s: 0 of 65 uses lost their server, and 14 of 66 without the rename.
