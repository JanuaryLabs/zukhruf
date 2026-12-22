# A shared container has a keeper that ends it when nobody used it for a time

Status: Proposed 2026-12-22 (backlog #5785, #6796, #7411, #7394). Not decided: see the open question at the end.

Decision-makers: Ezz decided on 2026-12-22 that this paper also covers a shared server that nobody uses. The idle time is his to set; 15 minutes is proposed.

A shared server goes today when it is older than one day, nobody uses it, and the reaper of a later run looks. With no later run it stays. [Testing ADR 0019](../../../testing/docs/adr/0019-a-shared-servers-name-comes-from-its-request-and-the-global-teardown-removes-it-after-a-ttl.md) rejected on 2026-11-09 an idle time (Docker keeps no time of the last use), an end with the last user (each run starts cold) and a server that ends itself (it needs a helper container). On 2026-12-06 about 128 such containers held about 52 GiB on devbox, and the machine froze for 3 hours.

## Decision

1. A shared container runs in the process namespace of its keeper, so the end of the keeper, for any reason, ends it.
2. A user first takes a lease that names the request, and then looks for the keeper. The keeper first gives up its name, and then lists the running leases. A lease that was created and never started is no user. So one of the two always sees the other, as in [testing ADR 0014](../../../testing/docs/adr/0014-a-test-process-holds-a-process-lease-and-the-global-teardown-keeps-the-shared-servers-of-a-version-that-has-one.md). The keeper reads the clock of the engine, opens the events since that time, and then lists the running leases. An open stream alone does not prove that events arrive. It does the three again after each break of the stream. It lists again at each event of a lease. An event only says "look again"; the list is the truth.
3. When there is no lease for the idle time, the keeper gives up its name, lists once more, and ends when there is still none. A new user cannot find it by its name any more and starts another keeper. When the list has leases, the keeper waits for the end of those leases only, by their ids, and then ends.
4. The caller gives the idle time. The package has no default.
5. Two calls share a container when the body, the idle time and the number of the keeper's protocol are equal. The name of the keeper is a hash of the three, with no effect of the order of keys and no version of the package. The number changes only when two versions of the package could remove each other's container, so a release does not end all shared containers.
6. The name of the container comes from the id of its keeper. Each user that finds no container creates it, the engine lets one create win, and the others take that one. So a process that dies between the two creates blocks nobody. A user that finds a container that never started starts it. A user whose keeper or container is gone at the start begins again. It never gets a container that is being removed. The keeper gets its name only once it runs. A name that belongs to something else rejects with `NameTakenError`.
7. The `signal` of a user aborts when the keeper ends.
8. The keeper follows points 6 and 9 of [ADR 0002](./0002-a-reaper-has-one-owner-ends-each-step-on-its-answer-and-leaves-the-rest-to-the-next-reaper.md).

## Considered Options

- **An age, as today.** It says nothing about use.
- **The end with the last user.** It needs no timer. Each first use then waits for a cold start, and what the users share inside the container, such as templates, is made again. Measured on devbox: 1.7 s for Postgres, 5.3 s for SQL Server.
- **One reaper for all shared containers.** When it dies, every shared container stays.
- **The container ends itself.** It needs the help of each image.
- **A sidecar in the namespace of the container.** A sidecar that is killed leaves the container.

## Consequences

- The idle time is a timer, and the keeper is a watcher. No event says that nobody will come any more, so only a timer or the end with the last user can decide it. The keeper polls nothing: it waits for the events of the engine. No lifetime of an owned object depends on the timer.
- A keeper that finds users after it gave up its name stays until those users end. For that time there can be two containers of one kind.
- A caller that removes a shared container that does not answer ends it for all its users. The package cannot tell a slow container from a dead one.
- After a restart of the engine, keeper and container are both gone. With `live-restore` both run on, and the keeper opens the events again.

## Confirmation

A probe with an idle time of 2 s held the moment of the end open for 0.5 s: 0 of 65 uses lost their server, and 14 of 66 without the rename. A test must hold that moment open too: without it, the form without the rename lost nothing either. Not probed: the gaps between the uses of a server, from which the idle time should come; whether the idle time counts the sleep of a laptop; whether a keeper, as process 1 of the namespace, collects the ended processes of its container, as a lease does.

## Open question

Ezz ruled on 2026-12-06 that a watcher is only a last resort, and on 2026-12-16 that no timer ends a lifetime of a test's objects. He agreed on 2026-12-22 that a shared server goes without a later run. The two forms that do that are this keeper, with an idle time (15 minutes proposed), and the end with the last user.
