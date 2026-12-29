# A killed test process leaves nothing, because its reaper ends with its hold, not with an age

Superseded in part on 2026-12-29 (#11961, #9631): the copy of the reaper is gone. A killed test process still leaves no container that runs, and no timer and no age decides a lifetime. The tests that stay on a real engine make only containers (and one build that fails, which leaves no image). The kernel ends them: each test process holds one container by its standard input (`withProcess` in `src/testing/engine.ts`), and the containers of its tests run in the PID namespace of that one, with `AutoRemove`. When the process ends, by any path, the kernel closes the attach, `cat` reads the end of its input, and the kernel ends each process of the namespace. Before that, the tests that made networks, volumes, images and tags went, because these have no process that the kernel can end; the suites of `@zukhruf/docker-reaper`, `@zukhruf/compose-stack` and `@zukhruf/testing` use those calls on a real engine. Why: the copy was 770 lines that served only these tests. What this gives up: the engine keeps a container with no process, so a SIGKILL leaves a container that has no process or no `AutoRemove` at that moment: one between its create and its start, and those of the eight cases that need a container that stopped or never started, which each test removes itself. Four kills of `docker:test` on 2026-12-29, 15 s after the kill: 0, 4, 0 and 3 containers, five of them between create and start, none of them running. The text below is the decision of 2026-12-16.

Status: Accepted 2026-12-16 (backlog #4791, which also took #7239 part 2).

Decision-makers: Ezz, on 2026-12-16: lifetimes end when the kernel closes a socket, never by a timer; option (a) of #4791; the extraction of the engine lease stays filed (#8564). The zukhruf session of #4791 built it from @zukhruf/testing's reaper hold and from Ryuk.

The tests of this package make containers, networks, volumes, built images and image tags on the engine. Each test removes its own objects in a `finally` block. A SIGKILL of a test process skips that block, so its objects stayed on the engine for good: on 2026-11-19 the mac-mini engine held 26 containers, two `zukhruf-test-…` networks and one tag from killed runs (#4791). The reaper of `@zukhruf/testing` removes the objects of a run for its consumers, but this package cannot import it: `@zukhruf/testing` depends on `@zukhruf/docker`.

## Decision

Each test process of this package holds a test reaper of its own on the engine (`src/testing/reaper.ts`), and labels its objects only after it holds it.

1. `heldRun(t.signal)` (`src/testing/engine.ts`) waits until the process holds its reaper, then gives `<process run id>-<uuid>`. A test puts that value in `dev.zukhruf.docker.test` and in its `zukhruf-test-<run>` names. Each test keeps a value of its own, and the prefix ties the value to the process.
2. The hold is an exec of `cat` in the reaper. The kernel ends it when the process dies, by any path. The reaper then waits a grace, closes its door, and removes, in Ryuk's order, the containers, networks, volumes and labelled images whose value starts with the run id, then the run's tags by their name (`reference=zukhruf-test-<run>-*`): a tag has no label, and a removal by image id would also delete a shared image such as `hello-world`. Then it removes itself.
3. A hold that ends while the process lives is taken again at the end of its output: on the same reaper, or on the next one when that reaper closed. No timer starts a try.
4. The reaper's own labels are not `dev.zukhruf.docker.test`, so its pass never removes it.
5. The code is a recorded copy of the reaper hold and `EngineLease` of `@zukhruf/testing` ([copied-code.md](../copied-code.md)). The engine lease is now in three places and the keep-alive byte in five; their extraction is #8564 and #5575.

## Considered Options

- **Prune test objects older than a bound before a run starts** (09c9fd12: `docker network prune --filter label=… --filter until=5m`). Rejected by Ezz on 2026-12-16 and removed in d0d85f52: an age decides the lifetime, and a killed run's objects live until the next run. `docker.networks.prune()` stays as Engine API coverage.
- **Ryuk's TCP connection as the hold.** Ryuk needs a port that the client reaches, which an `ssh://` engine does not give; the exec hold works over any engine that the client reaches. `@zukhruf/testing` ADR 0033 also rejected an attach to the reaper's own input, since a restarted reaper reads an input that never ends.
- **A second label for the process beside the per-test value.** It changes every create site (106 uses of `TEST_LABEL` in the test files) and still misses the tags, which carry no label. The prefix of the run value covers both.
- **One filter by the label key alone.** It would remove the live objects of the other test files of the same run, which run in other processes, and of other machines on the same engine.

## Consequences

- A killed `docker:test` leaves no object of its own. The check: SIGKILL the file set mid-run, and once its reapers are removed, list the objects of `dev.zukhruf.docker.test` and the `zukhruf-test-*` tags.
- Two timers of the copied script decide a lifetime, as in `@zukhruf/testing`: an unverified reaper's sleep before it exits, and the wait for a first holder after an engine restart (#8565).
- When the engine cannot be reached, a lost hold is not taken again at once; the next `heldRun()` takes it, at the start of the next test.
- The helpers that start an sshd container label nothing, so the reaper does not cover them.

## Confirmation

- `src/testing/reaper.test.ts`: a child process that holds the reaper makes a container, a network, a volume, a built image and a tag, and is killed with SIGKILL; after the reaper's pass all five are gone, `hello-world` stays, and the objects of the live test process stay. Two mutants fail it: a match on the label key alone, and a removal of tags by image id (c71664f6). A third fails its retake case: no retake after a lost hold (5c8196d3).
- The SIGKILL acceptance of 2026-12-16 on devbox: the docker:test file set killed mid-run, 11 reapers, and after their removal no container, network, volume, image, tag or reaper of those runs.
