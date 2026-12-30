# A shared container has a keeper that ends it with its last user

Status: Accepted 2026-12-22 (backlog #5785, #6796, #7394). Built.

Decision-makers: Ezz. He decided on 2026-12-22 that this paper also covers a shared server that nobody uses, and then on its end: "we need to support both ttl and ttidle but for file them for later. no timer for now".

Before this record, a shared server of `@zukhruf/testing` went when it was older than one day, nobody used it, and the reaper of a later run looked. With no later run it stayed. [Testing ADR 0019](https://github.com/JanuaryLabs/zukhruf/blob/705926f4d0c1f793cd61012de3be677f74182dcb/packages/testing/docs/adr/0019-a-shared-servers-name-comes-from-its-request-and-the-global-teardown-removes-it-after-a-ttl.md) rejected on 2026-11-09 an idle time (Docker keeps no time of the last use), an end with the last user (each run starts cold) and a server that ends itself (it needs a helper container). On 2026-12-06 about 128 such containers held about 52 GiB on devbox, and the machine froze for 3 hours.

## Decision

1. A shared container runs in the process namespace of its keeper, so the end of the keeper, for any reason, ends it.
2. A user first takes a lease that names the request, and then looks for the keeper. The keeper first gives up its name, and then lists the living leases. A lease that was created and never started is no user, and neither is one whose owner died around a restart. So one of the two always sees the other, as in [testing ADR 0014](https://github.com/JanuaryLabs/zukhruf/blob/705926f4d0c1f793cd61012de3be677f74182dcb/packages/testing/docs/adr/0014-a-test-process-holds-a-process-lease-and-the-global-teardown-keeps-the-shared-servers-of-a-version-that-has-one.md). The keeper opens the events, sends itself a signal that does nothing until that signal comes out of the stream, and then lists the living leases. An open stream alone does not prove that events arrive. When the stream breaks, it does the three again. When it cannot reach the engine any more, the daemon restarted and cut every user, so it ends, and its container with it. It lists again at each event of a lease. An event only says "look again"; the list is the truth.
3. When there is no lease, the keeper gives up its name at once, lists once more, and ends when there is still none. A new user cannot find it by its name any more and starts another keeper. It looks at its name again before it ends, because a user whose call was aborted can still give it the name back. When the list has leases, the keeper waits for the end of those leases only, by their ids, and then ends.
4. There is no timer. A time to live (an age from the create) and a time to idle (a time from the end of the last use) come later as options (#7411).
5. Two calls share a container when the body and the number of the keeper's protocol are equal. The name of the keeper is a hash of the two, with no effect of the order of keys and no version of the package. The number changes only when two versions of the package could remove each other's container, so a release does not end all shared containers.
6. The name of the container comes from the id of its keeper. Each user that finds no container creates it, the engine lets one create win, and the others take that one. So a process that dies between the two creates blocks nobody. The user gets the container created and starts it itself, so a caller can attach first and keep the output of a container that fails at its start (Ezz, 2026-12-23: "Yes, created"). A second start is no error. A user whose keeper or container is gone at the start begins again. It never gets a container that is being removed. The keeper gets its name only once it runs. A name that belongs to something else rejects with `NameTakenError`.
7. The `signal` of a user aborts when the keeper ends, and when the shared container is gone.
8. The keeper has the socket of the engine, and the shared container is in its namespace. The kernel lets root of that container open the files of a process there, when the process has no capability more: a probe reached the engine through `/proc/1/root` (2026-12-23). So the keeper has one more, `BLOCK_SUSPEND`, which is not in the default set of Docker and gives it nothing that counts. The same probe was then refused. A body that asks for `SYS_PTRACE`, for all capabilities or for `Privileged` still reaches the engine.
9. A shared container has the label of an owner with no value. An image that was made with `labels()` would else give it the label of its owner, whose reaper then removes the container under its other users.
10. The keeper follows points 6 and 9 of [ADR 0002](./0002-a-reaper-has-one-owner-ends-each-step-on-its-answer-and-leaves-the-rest-to-the-next-reaper.md).
11. The keeper is process 1 of its container's namespace, so it collects the ended processes of that container. Its shell does so only while it waits for a command, a job or a pipeline. So the keeper never waits in the builtin `read` alone: 200 of 200 ended processes stayed as zombies then, and 0 in the other three forms (one run each, 2026-12-22).

## Considered Options

- **An age, as today, or an idle time.** Each needs a timer, and Ezz wants none for now. No event says that nobody will come any more, so a container that stays for the next user needs one. Bazel, Gradle and the services of systemd time their own idle end.
- **One reaper for all shared containers.** When it dies, every shared container stays.
- **The container ends itself.** It needs the help of each image.
- **A sidecar in the namespace of the container.** A sidecar that is killed leaves the container.

## Consequences

- A run that starts when no other run uses the container waits for a cold start: 1.7 s for Postgres and 5.3 s for SQL Server on devbox. What the users share inside the container, such as templates, is made again. Testing ADR 0019 refused this end on 2026-11-09 for that cost. Runs that overlap still share.
- The keeper is a watcher, but it polls nothing and waits for no time: it waits for the events of the engine.
- A keeper that finds users after it gave up its name stays until those users end. For that time there can be two containers of one kind.
- A caller that removes a shared container that does not answer ends it for all its users. The package cannot tell a slow container from a dead one.
- After a restart of the engine, keeper and container are both gone. With `live-restore` both run on, no user has its connection any more, and the keeper ends them.

## Confirmation

A probe with an idle time of 2 s held the moment of the end open for 0.5 s: 0 of 65 uses lost their server, and 14 of 66 without the rename. A test must hold that moment open too: without it, the form without the rename lost nothing either. Not probed: the end with no idle time; how much longer the suites of `@zukhruf/testing` and its consumers take when a server ends between two test files.
