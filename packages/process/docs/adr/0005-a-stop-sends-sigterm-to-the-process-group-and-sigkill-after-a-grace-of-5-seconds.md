# A stop sends SIGTERM to the process group, and SIGKILL after a grace of 5 seconds

Changed in part on 2026-12-25 (#11092) for the moment that the limit for the outputs begins. The note of #10846 below says that a stop waits for the outputs at most the grace once the group is gone, and that an aborted run closes its outputs then. After a SIGKILL, a killed member that its parent has not reaped yet can still be in the group (the note of #11051 below). So that limit begins, and an aborted run closes its outputs, once the program has exited and no member of the group can run on ([ADR 0020](./0020-a-started-process-tells-its-exit-apart-from-the-end-of-its-output-and-a-stop-waits-for-the-outputs-at-most-its-grace.md)).

Changed in part on 2026-12-25 (backlog #11051), by the session of #11051 from the leaders and a measurement, with the owner away, for the end of a stop that sends SIGKILL. The Decision below says that a stop resolves with the end of the process, but the stop inside the package returned at its SIGKILL, before this program had seen the exit. So a start whose `admit` threw rejected while the program was still a zombie in its group: in 60 of 60 forced runs, with a program that ignores SIGTERM or with the event loop blocked until after the grace (probed on Linux). Now a stop waits for the exit of the program after its SIGKILL too, with no limit, because no program can refuse a SIGKILL: 0 of 60 runs. Go does the same: `Wait` of `os/exec` waits for the exit with no limit, also after the `Kill` at `WaitDelay`, which then limits only the wait for the pipes (`exec.go` of Go 1.26, lines 836, 930 and 948). So does execa 10.2.1: after the SIGKILL of `forceKillAfterDelay` (`lib/terminate/kill.js:87`), its promise still waits for the `'exit'` event (`lib/resolve/wait-subprocess.js:125`). After a SIGKILL a stop does not wait for the other members of the group. They cannot run on, but one that its parent has not reaped yet can still be in the group when the stop resolves, such as the watcher of the keeper, which init reaps: in 13 of the same 60 runs, at a load average of 37 to 51. A stop that sends no SIGKILL still resolves only when no member is left. On Windows a stop also waits for the exit after it kills the program at the grace.

Changed in part on 2026-12-25 (backlog #11069), by the session of #11069 from the leaders and a measurement, with the owner away, for the clock of a stop. The Decision below puts the grace on the `clock` of the command. Both graces stay there, the one before the SIGKILL and the one for the outputs. The poll that asks whether the group is empty, every 10 ms, was on that `clock` too, and it now runs in real time, because a process ends in real time whatever clock a test gives. With a clock that stands still, a `close()` of a `Coprocess` was still pending after 3 s in 19 of 20 runs, and in 0 of 20 with the poll in real time (probed on Linux). Go does the same: under `testing/synctest`, the `WaitDelay` of `os/exec` is on the fake clock and the wait for the process is not. .NET polls a process that is not its child in real time. No event of Node.js replaces the poll: the exit of a program tells of one process, and not of its group. On Windows a stop has no poll: it waits for the exit of the program.

Superseded in part on 2026-12-25 (#10741) for Windows, which the Decision below leaves open. A stop there kills the process tree at once, with `taskkill /T /F` through `killDescendants` of execa. The package does not use `forceKillAfterDelay`: the grace waits on the `clock` of the command there too. It is the limit for the outputs, and at the grace the program itself is killed when it is still there. The proof on Windows is backlog #6161 ([ADR 0021](./0021-on-windows-a-run-and-a-start-share-one-start-with-no-keeper-and-a-stop-kills-the-process-tree-at-once.md)).

Changed in part on 2026-12-25 (backlog #10846), by the session of #10846 from the leaders and the probes, with the owner away, for the end of a stop: once the group is gone, a stop waits for the outputs at most the grace once more, and then closes them. The Decision below says that the disposal also waits for the streams to close, with no limit. A child that left the group and held an output then held the stop for as long as it lived. Go's `WaitDelay`, the grace in the table below, is one duration for both waits. An aborted run closes its outputs when the group is gone ([ADR 0020](./0020-a-started-process-tells-its-exit-apart-from-the-end-of-its-output-and-a-stop-waits-for-the-outputs-at-most-its-grace.md)).

Superseded in part on 2026-11-28 (#6155) for the signals of a stop. SIGCONT follows the SIGTERM, so a frozen member handles it in the grace ([ADR 0014](./0014-a-stop-sends-sigcont-after-its-sigterm-so-a-frozen-member-ends-in-the-grace.md)).

Status: Accepted 2026-11-27 (backlog #6077).

Changed in part on 2026-11-27 (backlog #6161): CI has no Windows runner, so no Windows run probes the stop before the build, and by the ruling of 2026-10-20 no step waits for one. On Windows execa stops the process tree with `forceKillAfterDelay` and `killDescendants` on its own timers, not on the clock of the command. Its proof is backlog #6161.

Decision-makers: the zukhruf session of backlog #6077 proposes this from the leaders and from [coprocess ADR 0001](https://github.com/JanuaryLabs/zukhruf/blob/aeff1050/packages/coprocess/docs/adr/0001-the-exit-is-an-event-and-the-package-uses-execa.md), deleted with the package in #6155. Ezz rules on it in the review of the paper.

A process can need time to stop. On 2026-10-26 a probe of coprocess ADR 0001 sent SIGTERM to three helpers: the Vision helper (Swift) and the transcription helper (Rust) stopped in 4 to 7 ms, and the Claude command-line program saved its state and stopped in about 900 ms. A process can also start its own children: `sshd` starts one `sshd` for each connection, and a shell starts its commands. SIGKILL to the first process leaves them running. In the other repositories, the wrappers stop with SIGKILL (sdk-it `runNode`, deepagents `AppleContainer`), with SIGINT (context-compiler `running` and `ambient`), or with SIGTERM and then SIGKILL after 2 s (text2sql `killGracefully`). Three files of zukhruf kill a process group by hand (`signalGroup` in the three copies of `sshd.ts`).

## The leaders

| Leader                   | Stop                                         | The step from SIGTERM to SIGKILL              | Children                                         |
| ------------------------ | -------------------------------------------- | --------------------------------------------- | ------------------------------------------------ |
| Go                       | `Cmd.Cancel` (default `Kill`)                | `Cmd.WaitDelay`                               | `SysProcAttr.Setpgid`; the caller signals `-pid` |
| CliWrap                  | a graceful and a forceful cancellation token | the time between the two tokens               | the forceful kill takes the process tree         |
| execa                    | `kill()`, a `cancelSignal`                   | `forceKillAfterDelay`, default 5000 ms        | `killDescendants`                                |
| Kubernetes               | SIGTERM to the container                     | `terminationGracePeriodSeconds`, default 30 s | the whole container                              |
| systemd                  | `KillSignal=SIGTERM`                         | `TimeoutStopSec`, default 90 s                | `KillMode=control-group`                         |
| Python, .NET, Deno, Rust | `terminate()`, `Kill()`, `kill()`            | none built in                                 | .NET `Kill(entireProcessTree)`                   |

## Decision

- `stop()` of a started process sends SIGTERM to its process group. When the group is still alive after the grace, it sends SIGKILL to the group. It resolves with the end of the process.
- The grace waits on the `clock` of the command, a required input with no default, as [root ADR 0004](../../../../docs/adr/0004-a-library-that-waits-takes-the-clock-as-an-input.md) asks of a library that waits. Thus a test proves a grace on a fake clock: a process that ignores SIGTERM still runs 1 ms before the grace and is gone at it, with no wait of seconds and no bound on the wall clock. The keeper's own wait after the end of its parent (ADR 0004) is a `sleep` that the parent found on its own PATH and gave the keeper at an absolute path, on the time of the machine, because no clock of the parent is left then.
- The grace is 5000 ms unless the caller gives `grace`. That is the default of execa, which coprocess uses today.
- An abort of the `signal` of a run or of a started process is a stop.
- The disposal of a started process (`await using`) is a stop that also waits for the streams to close.
- On Windows there are no signals and no process groups. What `killDescendants` and `forceKillAfterDelay` of execa do there is open: a Windows CI run probes it before the build, and its result goes into this ADR.

## Considered Options

- **SIGKILL at once**, as sdk-it and deepagents do. A process that saves its state loses it.
- **SIGTERM only.** A process with a handler that never ends stays.
- **Only the process, not its group.** The children of `sshd` and of a shell stay.
- **30 s, as Kubernetes.** A test waits 30 s for a process that ignores SIGTERM. 5 s gave the Claude program its 900 ms, and execa and coprocess already use it.
- **SIGTERM to the group, SIGKILL to the group after 5 s.** This option was selected.

## Consequences

- The three copies of `signalGroup` and text2sql's `killGracefully` go.
- A caller that needs another grace gives `grace`. A caller that needs SIGINT first sends it itself through `pid`; the package has no option for the first signal yet (later).
