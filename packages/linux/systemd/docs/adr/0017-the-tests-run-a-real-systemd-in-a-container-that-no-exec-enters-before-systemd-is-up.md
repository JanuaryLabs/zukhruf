# The tests run a real systemd in a container that no `exec` enters before systemd is up

Tests changed on 2026-12-29 (#11961): of the tests that this document names, these stay: "--host= reaches the manager of the other machine with each program", "--machine=<user>@.host reaches the manager as that user with each program" in `src/connection.test.ts`. The others are deleted. The behavior of `waitFor()` and the umask of a program in the container have no test any more. A test runs on 263, and on 259 only when 259 does something in another way.

Superseded in part on 2026-12-26 (#10186) for what CI has run, in the last item of "Consequences". CI has now run the whole suite, for commit 857eae69c, and all 2,303 tests passed ([run 51873239655](https://github.com/JanuaryLabs/zukhruf/actions/runs/51873239655)). The suite took 36 min 12 s on one GitHub runner with 4 CPUs. A run on a Mac with Docker Desktop is still not proved.

Superseded in part on 2026-12-26 (#10186) for the umask of a program in the container, which this record left to the engine. Each program that a test starts in the container now has the umask 022. An `exec` takes the umask of the engine's own processes, which differs between machines. Ten tests passed on one machine, where that umask is 0, and failed on a GitHub runner. With the umask 022 they failed in the same way, with the same message, on the first machine. The umask of the runner itself was not read. `execIn()` in [`src/testing/machine.ts`](../../src/testing/machine.ts) sets the umask before each program. `src/testing/machine.test.ts` proves it for `root` and for `runner` on each systemd: "each program that a test starts as `<user>` has the umask 022, on systemd `<release>`".

Status: Accepted 2026-12-25 (backlog #10186).

Decision-makers: the session of #10186, on the container, on what its first `exec` waits for and on the one wait of the test programs, from the measurements and the sources below.

The package drives systemd, so its tests must ask a real one. They install, start and stop units, and some change the system manager. They must not do that to the machine that a person works on. They must also run in the Linux jobs of CI, and the aim is that they run on a Mac with Docker.

A container can have systemd as its first process. But the first machine of the tests had a fault. It sent its first `docker exec` at once, and again until systemd answered. After such a start, the container often had no `cpu`, `memory` and `pids` controller, so a limit such as `MemoryMax` had no effect. The cause has three steps:

1. systemd moves itself and each process of the container's root cgroup to `init.scope` (systemd v263, `src/core/cgroup.c`, lines 3374 to 3384; v259 does the same). Then it turns the controllers on, with a write to `cgroup.subtree_control` of the root cgroup.
2. An `exec` that comes between the two joins the root cgroup.
3. The kernel refuses the write while a process is there: only "domain cgroups which don't contain any processes can have domain controllers enabled" ([cgroup-v2, "No Internal Process Constraint"](https://docs.kernel.org/admin-guide/cgroup-v2.html#no-internal-process-constraint)). The log of systemd says "Failed to enable controller memory for (/sys/fs/cgroup/cgroup.subtree_control): Device or resource busy".

## Decision

Each test that asks systemd starts its own container, with systemd as the first process, and no `exec` enters the container before systemd says that it is up.

- **Two versions of systemd.** `DISTRIBUTIONS` in [`src/testing/machine.ts`](../../src/testing/machine.ts) has Debian unstable with 263, the newest stable release, and Ubuntu 26.04 with 259, the oldest that upstream still maintains. The base images are pinned by digest, and the packages by a day of the archive.
- **No `--privileged`.** The container gets `writable-cgroups=true` and a tmpfs on `/run` and on `/run/lock`. It gets no added capability and no folder of the host.
- **A TTY, and a wait for one line of the log.** systemd writes its status to `/dev/console`, which a container has only with a TTY. `startMachine()` waits there for "Reached target Multi-User System". Only then does the first `exec` run `systemctl is-system-running --wait` and start the manager of the user `runner`. A state of `degraded` fails the start, so a unit of the image that fails is a fault of the image.
- **The test program runs in the container.** `runProgram()` gives Node.js a module that imports the built package, as root or as `runner`. The disposal of the container is the only cleanup.
- **One bounded wait for the test programs.** A module in the container cannot import `waitFor()` of `@zukhruf/testing/async`. [`src/testing/wait-for.ts`](../../src/testing/wait-for.ts) gives it the same contract as text: `waitFor(check)` and `waitForState(unit, expected)`. The bound is one minute, and no caller can change it. After that, the error has the text of the check. When the check threw, the `cause` is its last error. When no call of the check ended, the `cause` is the text "The check did not end."

## Considered Options

- **The user manager of the person who runs the tests.** A test that fails leaves its units on that machine, and the system manager stays untested.
- **That user manager, with a temporary `XDG_CONFIG_HOME`.** The manager runs already and does not read the variable of a client.
- **A fake `systemctl`.** [Root ADR 0005](../../../../../docs/adr/0005-a-project-that-needs-macos-runs-its-targets-on-a-macos-runner.md) refused this for launchctl: "The tests then prove the fake."
- **The package on the host, which drives the container from outside.** An install also writes files, so the package would need a second seam, for the folder. The tests would then prove a composition that no user runs. A user runs the package beside its systemd.
- **`--privileged`.** Not needed: the smaller rights are enough.
- **Send the first `exec` again and again until it passes.** This was the first form, and it has the fault above: 0 of 20 machines had their controllers.
- **Let the shell of the `exec` move itself to `init.scope` first.** The `exec` is in the root cgroup before its shell can move, so the window is smaller but still open. This is from the order of the steps. No run failed in this way.
- **An entrypoint that arranges the cgroups.** It does what systemd does already, and a later `exec` can still come before the write.

## Consequences

- A start takes longer: the median went from 0.40 to 1.00 seconds on 263, and from 0.38 to 0.68 on 259.
- Once the controllers are on, a later `exec` cannot turn them off. The kernel then refuses the root cgroup to each `exec`, and runc puts the process in the cgroup of the first process, `init.scope`.
- No document of systemd promises that the controllers are on by that line of the log. It is a measurement, and kind calls its own use of the line "an approximation". A new version of systemd needs the measurement again.
- The tests need Docker Engine 28.0.0 or newer, the first with `writable-cgroups=true` ([moby #48828](https://github.com/moby/moby/pull/48828)).
- **A container cannot show everything.** It has no loop device and no autofs, and it can mount nothing. For a mount, an automount, a swap, a device and a disk image, the tests prove the text, the arguments and the errors. The parts that work were seen once, in a virtual machine with systemd 261.3 (README, "Write a mount, an automount, a swap and a device" and "Change a disk image"). A change to one of them needs that probe again.
- **No test file has a `waitFor()` of its own any more.** A test module that runs in a machine takes it from `src/testing/wait-for.ts`. `src/local-manager.test.ts` was the last with one of its own. A test on the host takes `waitFor()` of `@zukhruf/testing/async` or `poll()` of `@zukhruf/async`. Other loops stay: `src/path-file.test.ts` and `src/timer-file.test.ts` wait in a shell for 20 seconds at most, and some programs that a test starts in a unit, or in place of `systemctl`, look for a file or a state with no bound of their own.
- A check of the bounded wait that throws is asked again, whatever the error is. So an unexpected error fails the test only after the minute, as its `cause`.
- **No run on a Mac exists.** Docker Desktop needs 4.39.0 or newer there, for that engine.
- CI has run only the first commit of the package, c1f19e8aa, with `src/manager.test.ts` alone and with the old wait ([run 51668188669](https://github.com/JanuaryLabs/zukhruf/actions/runs/51668188669), passed). How long all the container tests take there is not known.

## Confirmation

- The controllers, measured on 2026-12-25 with Docker on Linux. Each machine was read at once and after 10 more calls of `exec`:

  |                                            | systemd 263     | systemd 259     |
  | ------------------------------------------ | --------------- | --------------- |
  | `cpu memory pids` are on, with this wait   | 20 of 20        | 20 of 20        |
  | the same, with an `exec` from the start    | 0 of 10         | 0 of 10         |
  | start, median (slowest), with this wait    | 1.00 s (2.01 s) | 0.68 s (1.42 s) |
  | start, median (slowest), with the old wait | 0.40 s (0.85 s) | 0.38 s (0.53 s) |

- `src/drop-in-file.test.ts`, "the empty value of a key that has no reset, though systemd takes it, is not its default", reads the limits of a service from its cgroup. With the old wait it was red in 15 of 15 runs on 263 and in 11 of 15 on 259, because the service found no `memory.max`. The 15 are two runs with the other tests and 13 of this test alone, each in a new container. With this wait it passed 10 of 10 times on each.
- The rights of the container, probed on 2026-12-24 with systemd 261.3 only: without `writable-cgroups=true`, systemd exits with 255 and "Failed to allocate manager object: Read-only file system". Without the two tmpfs, it exits with 255 and "Failed to mount tmpfs". With both, the state is `running`.
- `src/connection.test.ts` shows that one container is enough for the other transports: `--host= reaches the manager of the other machine with each program`, over a real ssh to the same container, `--machine=<user>@.host reaches the manager as that user with each program` and `--capsule= reaches the manager of the capsule with each program that takes it, and only for root`.
- `src/disk-image.test.ts`, "with no loop device each verb rejects with the words of systemctl", shows one limit of the container.
- The bounded wait: 18 mutants of the package, each of which makes a wait of a test never end. Eight are in the handles (scope, socket, path, slice and timer), and ten in `Busctl`, `Jobs`, `SystemdMount`, `SystemdRun`, `Manager` and `SystemdAnalyze`. For example, a unit that is gone reads as masked, or `exit(3)` does nothing. Each was red on 263 and on 259. The errors were read on 263: each is the error of the wait, "Waited a minute for …". For 14 mutants its `cause` is the last error of the check. For the other four the check never ended, and the `cause` is "The check did not end.": the `kill()` of a scope, the `kill()` of a slice, a wait for a job in `Busctl` that its signal does not end, and a `state()` with `wait` that never ends.
- `src/testing/wait-for.test.ts` shows that the wait ends after a minute at the latest, the text of the check in the message and the `cause`, with a mocked clock. It runs with no container. Ten mutants of `src/testing/wait-for.ts` ran: tests of the package on 263 and 259 caught four, and this test catches the other six.
- The versions: v263 came out on 2026-12-17. v259.12 came out on 2026-12-20 with new releases of 260, 261 and 262 in the same days, and the last release of 258 is v258.12 of 2026-10-17 ([releases of systemd](https://github.com/systemd/systemd/releases)).
- Leading tools:
  - kind has the same fault ([#2409](https://github.com/kubernetes-sigs/kind/issues/2409)) and the same cure. [`pkg/cluster/internal/providers/common/cgroups.go`, lines 33 to 47](https://github.com/kubernetes-sigs/kind/blob/17185adf67cb4ad4e9ed0e54e183fe4c321ab645/pkg/cluster/internal/providers/common/cgroups.go#L33-L47) waits for "Reached target .\*Multi-User System.\*", "so that `docker exec` can be executed safely without breaking cgroup v2 hierarchy". [`pkg/cluster/internal/providers/docker/provision.go`](https://github.com/kubernetes-sigs/kind/blob/17185adf67cb4ad4e9ed0e54e183fe4c321ab645/pkg/cluster/internal/providers/docker/provision.go#L439-L448) gives the container a TTY (line 138) and does the wait (lines 439 to 448).
  - moby has the same race in [`hack/dind`, lines 61 to 79](https://github.com/moby/moby/blob/ca531e74f4bc56829ed940802be727c0991f874f/hack/dind#L61-L79), where no systemd runs. It moves the processes and writes `cgroup.subtree_control` in a loop.
  - runc puts an `exec` in the cgroup of the first process when the kernel refuses the configured one: `addIntoCgroupV2` in [`libcontainer/process_linux.go`](https://github.com/opencontainers/runc/blob/e1a1ad5b5b6c90e7afa5b43db4f153d7caf4d2f0/libcontainer/process_linux.go).

The whole test target ran on 2026-12-26 on the source of zukhruf 2a5df6b5f, on one Linux machine with 32 cores that other work loaded: 2,280 tests in 46 files, and all passed. The run on all cores took 6 min 46 s (load average 11 at its start and 84 at its end). A second run, with the test processes pinned to four cores (`taskset -c 0-3`), took 16 min 53 s (load average 84 at its start and 32 at its end). The containers of the tests were not pinned and used all cores, so this is not the time of a machine with four cores.
