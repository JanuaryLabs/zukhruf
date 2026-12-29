# The owner holds its lease by an exec, because an engine forgets an attach at its restart

Status: Accepted 2026-12-22 (backlog #9641).

Decision-makers: Ezz ("Yes, build it"), from the probes below. He ruled before that no timer, age or missing message decides that an owner is dead, and that a process may lose what it holds when its connection to the engine is cut.

A lease ended because the kernel closed the attach of its dead owner, and the daemon then ended the input of the container. That last step is a call from the daemon to the shim of containerd, because the shim holds the input open too. A daemon that restarts with `live-restore` takes over the running containers, but it never makes that call for them (Moby 29.9.3, `AttachTask` in `daemon/internal/libcontainerd/remote/client.go`; the same on its main branch on 2026-12-22). So a lease whose owner died around a restart ran for ever, in 4 of 4 cases, and its name stayed taken. A new attach cannot end it either.

## Decision

1. The owner starts an exec in the container of the lease and keeps its connection open. The first process of the container reads a pipe that only the exec holds open. The kernel thus ends the container when the exec ends, for any reason. The first process stays `sh`, because it collects the ended processes of a container that runs in the process namespace of the lease: with `cat` in its place, 200 of 200 stayed as zombies.
2. The engine keeps execs in memory only, and no connection to it outlives its restart. The container has no health check, because the engine runs one as an exec. So a lease with a name and no exec has a dead owner, or one whose connection was cut. A waiter removes that container by its id and takes the name. No time decides.
3. The attach of the owner holds the container from its start until the exec holds it, so an owner that dies between two steps leaves nothing that runs. Then the owner closes the attach. When a container ends before the exec holds it, only the exit code of its first process tells why: a code of its own means that each container of the image fails, so the call rejects with the words of the shell, and the code of a kill means that another container can hold the lease. The state of a container that ends is no such fact: the engine can say for a moment that it still runs.
4. A container gets the name only after the engine lists its exec. An engine that does not list it rejects the call, because its waiters would call a living lease dead.
5. What a call reads about an owner is true for one life of the daemon only. A listening socket that outlives the daemon, such as the one of systemd, keeps a request and gives it to the next daemon, so two requests of one call can reach two lives. So a connection is open before each look, and its end makes the look out of date: the events of the container for a waiter, which then looks again, and the attach for a start, which then takes another container. Only a look decides; an event says no more than "look again". When the events end and the next look shows that the owner lives, the engine did not restart, so the call rejects with the reason, and does not try for ever.
6. The label of a lease has the value `exec`. Since 2026-12-29 (#9796) the package no longer reads the value: only the reaper of `@zukhruf/testing`, which is gone since 88d9e0f1c, had a lease that something else than an exec held. The value stays, because an older version on the same engine reads it.
7. The package alone judges a lease. `leases.isHeld(name)` tells whether a living owner has a name, and `lease.isHeld()` whether this owner still has its lease. The lock libraries that others use answer both themselves: `isLocked()` and `isHeldByCurrentThread()` of `ReentrantLock` in Java and of Redisson, `FencedLock` of Hazelcast, `GetLeader()` and `IsLeader()` of client-go, `Leader()` and `IsOwner()` of etcd. A consumer that reads the state of the container itself is wrong after a restart, as `DockerEngineStore` of `@zukhruf/mutex` was. A script that cannot import the package gets the rule as a function of the shell, `LEASE_STATE_SCRIPT`.
8. A process whose connection was cut removes the containers that it lost, at once when the engine answers, else at its next call on the same client.

## Considered Options

- **A connection to a published port, as Ryuk of Testcontainers.** The lease then ends by itself after a restart. But each owner must reach a port of the engine's host, which the package does not need today, and a port that others can reach needs a secret.
- **The socket of the engine in the lease.** It ends by itself too. The socket gives a lock all rights on the host.
- **A time to live, as etcd, Consul and ZooKeeper.** They need it because an owner may come back. An owner here may not. A time that is too short gives one name two owners.
- **A new attach after the restart.** Its close ends nothing.

## Consequences

- An owner that lives loses its lease at a restart of the daemon, as before, with `LeaseLostError`.
- A lease with no name whose owner died around a restart stays, because nobody waits for it. It takes 2.7 MiB, and about 10 MiB for its shim. `@zukhruf/docker-reaper` removes the ones of its owners.
- An image needs `mkfifo` too.
- An exec of somebody else in the container of a dead owner makes it look alive while that exec runs, or for ever when it was created and never started. A waiter then waits. This is on the safe side: it never gives one name two owners.
- A call that waits for a name keeps one stream of events open.
- An answer without the field of the execs says nothing about the owner, so it never makes a lease dead.
- A lease starts about 0.02 to 0.03 s later, for one exec.
- An owner whose process or network stands still can learn of the loss after the next owner started. That was so before. The fencing token of `@zukhruf/mutex` is for that.

## Confirmation

Probes of 2026-12-22, reports `~/.claude/scratch/research/lease-liveness-daemon-restart.md` and `reaper-build-proofs-2026-12-22`. Six processes wanted one name while the daemon was killed 12 times, on Docker Engine 29.9.3 and 29.10.1: 483 turns, 0 overlaps, with a prototype. With this package on 29.9.3: 20 restarts, 928 turns, 0 overlaps, and no call that waited for ever. An owner cut after each step of the start left nothing that ran after 200 ms. A second reviewer found, on an engine with a socket of systemd, that a restart between two requests of one call made it wait for ever; item 5 is the answer. A test holds the half of the waiter; the tests of the start, which takes another container, went on 2026-12-29 (#11961). Not probed: Docker Desktop, Podman, socktainer, a rootless engine, and the ssh transport of `@zukhruf/docker` across a restart.
