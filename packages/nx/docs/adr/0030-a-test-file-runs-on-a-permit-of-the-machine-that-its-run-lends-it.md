# A test file runs on a permit of the machine that its run lends it

Tests changed on 2026-12-30 (#11966): the test of two runs that together run `os.availableParallelism()` files at once is deleted. The other tests that the Confirmation names stay.

Amended on 2026-12-07 (#7597, #7277): a file holds its permit until its process ends, and a handle that a test leaves open kept a process alive after its last test with no limit: on 2026-12-07 three files of ssh, docker and testing held their permits for about 85 minutes after a test timed out at 300 s, and every run of the machine waited. The preload now subscribes to Node's `tracing:node.test:start` and `tracing:node.test:end` channels. Each time the root test of the file ends, it starts an unref'd timer of 10 s, Vitest's `teardownTimeout`; a test that starts cancels it. When it fires, the file writes `process.getActiveResourcesInfo()` to stderr (the reporter's failed-file line names the file) and exits with code 1, so the run fails that file and the permit comes back. `--test-force-exit` stays off: it would end the process too, but it hides the leak and skips `finally` blocks (#6631, #7229). The test "a test file whose process stays alive after its tests fails the run, and the failure names the file and its open handle" of `run.test.ts` proves it.

Status: Accepted 2026-12-05 (backlog #6828).

Decision-makers: the owner, who chose one limit on test files running at once, shared by every test run of the machine and sized from the CPUs (2026-12-05: "Size from CPUs", then "go for it"); who refused a store that polls ("no polls"); who moved `@zukhruf/mutex` to the base layer rather than build the limit on a weaker primitive (2026-12-05: "All four to base", root ADR 0001); and who approved the text of the plugin's refusal and the carrier in the plugin tests' workspace (2026-12-05); the zukhruf session 84db1e49 (mutex-ef), which measured the stores and the limit.

## Context

Each run of `node --test` limits only itself: `--test-concurrency` counts the files of one run, and Node refuses it in `NODE_OPTIONS` (`kDisallowedInEnvvar`). Nx starts several runs at once, and other terminals start more. On 2026-12-01 every file at once crashed a 14-core Mac (a watchdog reset) and starved CI's 4-CPU runners; with Node's default number of files per run (ADR 0026, the stopgap of 4a7a22db), CI still timed out tests at 300 s.

A probe on a 4-CPU devbox replica slowed to CI's speed ran CI's failing shard three times per setup (#6828): today's setup (4 Nx tasks, 3 files each) timed out 15, 7 and 9 tests at 300 s in 18.6 to 20.0 minutes; at most 4 files at once on the machine timed out 2, 0 and 0 in 16.6 to 17.7 minutes; also running the tests of a file one at a time took 47 minutes. So the limit is on test files across the machine, not on the tests inside a file.

## Decision

`run.js` lends permits of the machine to the test files of its run:

- It opens a `Semaphore` of `@zukhruf/mutex` with `os.availableParallelism()` permits over a `SocketStore` in `zukhruf-tests-<uid>` of the user's temporary folder. The name of the semaphore holds the number of permits, so a process that sees fewer CPUs, as in a container with a CPU limit, has a semaphore of its own.
- It listens on a pipe of its own (`@zukhruf/pipes`, `test-permits-<pid>`) and names it to the test process in `ZUKHRUF_TEST_PERMITS`. For each connection it takes one permit, writes one byte, and gives the permit back when the connection closes. The kernel closes the connection when the test file's process ends, however it ends.
- The preload `concurrent-tests.js` runs in the process of each test file (Node sets `NODE_TEST_CONTEXT` there). It connects, waits for the byte, and only then lets the file declare its tests, so no test timer runs during the wait. It then sets `ZUKHRUF_TEST_PERMIT_HOLDER` to its pid: every process that a test starts inherits it, and a run that has it lends no permits and asks for none. A nested run so works on the permit of its test file and never waits for a permit that its own file holds.
- The files of a run still start as Node's default allows (`os.availableParallelism() - 1` at once). A file that has no permit yet waits idle.

The runner, not a test file, is the candidate of the `SocketStore`. A test can block its event loop, and a leader that is silent for longer than its lease is ended by a follower (mutex ADR 0031): in a probe, a holder that blocked its loop for 25 s while it led was ended with SIGKILL after about 15 s. A runner runs no test code, so it never blocks.

## Considered Options

- **`TicketQueueFileStore`, a store without a leader, in the preload.** Fair, and a killed holder's permit came back after 28 ms, but each waiter reads its queue file on a timer (2.6% of a CPU each at 10 ms, 0.4% at 100 ms). The owner refused polling.
- **`SocketStore` in the preload, each test file a candidate.** Correct in the probe (at most 4 holders of 4, none lost), but the leader changed with nearly every file (550 to 610 role events in a run of 90 files), first-come held only inside one term (the slowest waiter waited 13 s against 6.5 s), and a test that blocks its event loop while it leads is ended by another test's process.
- **`FileLock` slots of `@zukhruf/fs`, to keep `@zukhruf/nx` off the domain layer.** A second counting semaphore beside the one of `@zukhruf/mutex`, which polls and has no order. The owner chose to move the primitives to the base layer instead (root ADR 0001, 22ce5487).
- **A permit that the run takes before it starts `node --test` (a jobserver).** A permit is a lock of the process that holds it and cannot pass to a test file's process, and a run that took one permit would run its files one at a time while other permits are free. GNU make's jobserver also loses the token of a job that is killed.
- **`NX_PARALLEL=1` with one file per CPU.** It removed the timeouts in the probe, but it limits one `nx` command only: the commands of several terminals add up, and a machine with many CPUs leaves them idle while one task runs.

## Consequences

- At most `os.availableParallelism()` test files of the machine run at once, across Nx tasks and terminals; in a test of two runs on 14 CPUs, 40 files ran at most 14 at a time.
- A test file waits for its permit before its tests load; the wait is no test time.
- A file that is waiting has started Node and the preload, and waits on a socket with no timer.
- Every test run of every repository loads `@zukhruf/mutex` and `@zukhruf/pipes` in the runner. In zukhruf the runner runs them from source, so an edit of either package that does not run stops the test runs of every session of the checkout.
- A process that a test starts with an environment of its own must keep `ZUKHRUF_TEST_PERMIT_HOLDER` when it starts a run of this runner: the plugin tests' `workspace()` passes it beside `NODE_OPTIONS`. A run without it would wait for a permit that its own test file holds.
- A sandbox around the test process must let it connect to the pipe that `ZUKHRUF_TEST_PERMITS` names (#7145).

## Confirmation

- `run.test.ts`: two runs at once with `--test-concurrency=<cpus>` and `cpus + 1` files each run at most `os.availableParallelism()` files at the same time, and pass with a `--test-timeout` shorter than the last files' wait; two runs of `cpus` files each, where each file waits until `cpus` files have started across both runs, run that many at once (since 998ae881, #7566: a peak count in a fixed 1 s window failed under load); a run that a test file starts finishes while the files hold every permit; `cpus` files that kill themselves with SIGKILL give their permits back, so the file after them runs.
