# A worker that the pool stops on purpose is no early exit, and an eager pool replaces it at once

Amended 2026-12-25 (#8249): an error that the worker's `run` throws kills no worker. The owner fails the job, or tries it again after a `WorkerUnavailableError` ([ADR 0029](./0029-a-job-whose-worker-cannot-serve-now-waits-a-back-off-and-tries-again-until-the-kinds-time-limit.md)). The worker stays in its slot, and the next job, or a retry of the same job, can run on it. "The run threw" below is true only for an error of the owner itself while the worker still runs, such as a check of the caller's presence that throws. piscina 5.4.0 (`dist/index.js` 183-195) and tinypool 2.2.0 (`dist/index.js` 516-527, without its options that recycle a worker) also keep the worker of a task that threw.

Status: Accepted 2026-12-06 (backlog #7327).

Decision-makers: Ezz chose on 2026-12-06 in the zukhruf session mutex-2d, from the research for #7327 (`~/.claude/scratch/research/7327-deliberate-kill-backoff.md`): "Yes, as Erlang/systemd". The research decided the rest: the kill at the kind's time limit stays an early exit.

The owner kills the worker of a running job when nobody needs the run any more: the caller left (ADR 0021), the store took the job back at a touch (ADR 0020), or the run threw. The slot then took the same state as a worker that exited by itself, and its release counted an early exit (ADR 0005). Thus repeated cancels on one slot doubled the back-off of an eager pool, up to 60 s, as if the worker crashed. The #7322 triage found it on 2026-12-06. No job waited for it, because a job that needs a slot in a back-off starts its worker at once. But an eager pool stayed cold for that time.

The leading supervisors keep a stop of their own apart from a crash:

- Erlang's supervisor kills a child in `shutdown/1` and flushes its `'EXIT'` (`unlink_flush`), so the exit never reaches `add_restart` and never counts toward the restart intensity.
- systemd sets `forbid_restart` in `service_stop` ("Don't create restart jobs from manual stops"). Its watchdog and timeout kills still count as failures under `Restart=on-failure`.
- piscina 5.4.0 removes the worker of an aborted task and starts the next one at once. It has no back-off.
- Kubernetes counts every exit of a container in CrashLoopBackOff. Its own kill is the liveness kill, a kill for health, the same kind as systemd's watchdog.

## Decision

A worker that the pool kills because nobody needs its run is stopped, not lost. The slot has its own state for it, `stopped`, beside `lost`: `Slots.stop` enters it, and `Slots.kill` still enters `lost`. The release of a stopped slot closes the worker and counts no early exit. An eager pool starts the next worker at once, with no back-off. A stopped worker that ran 10 minutes ends the back-off, as an evicted worker does (ADR 0006). The exit of a stopped worker comes to nothing, as Erlang flushes the exit of its own kill.

The owner aborts the end of a run with the run's outcome as the reason. Its listener kills the worker only for the end of the kind's time limit: a run that hangs is a failure, as systemd's watchdog kill is, and its kill stays an early exit. Every other end stops the worker.

## Considered Options

- **A flag on `lost`, such as `deliberate: true`.** It lost, because a flag lets the two kinds of kill share fields and paths. Two states route each kill by its type.
- **Count every kill, as Kubernetes does.** It lost, because the pool knows why it kills, and a cancel says nothing about the health of the worker.
- **Stop the worker at the time limit too.** It lost, because a hung run is a fault of the worker or its input. systemd and the kubelet count their health kills.

## Consequences

- Cancels on one slot keep an eager pool warm: each cancel costs one warm start, not a growing wait.
- A hung run still raises the back-off of its slot.
- The count of early exits of a slot does not change at a stop. A slot in a back-off before a stop goes on from its count at the next early exit.

## Confirmation

- `src/pool-workers.test.ts`, "an eager owner that kills the worker of a cancelled job starts the next worker in its slot at once, and the cancels raise no back-off": red before the change ("the slot of a starts at once", 0 !== 1), green after it. It cancels three running jobs on one slot, and then a worker that exits by itself waits the first back-off, 1 s.
- `src/pool-workers.test.ts`, "an eager owner that kills the worker of a job at the kind's expireInSeconds starts its slot again after the back-off of an early exit": green before and after the change.
- Erlang/OTP `lib/stdlib/src/supervisor.erl` (master): `shutdown` 1614-1625, `unlink_flush` 1683-1690, `do_restart` 1431-1449, `add_restart` 1477-1478.
- systemd `src/core/service.c` (master): `forbid_restart` 3733-3737, `service_shall_restart` 2446-2453; the `Restart=` table of `systemd.service(5)`.
- Kubernetes `pkg/kubelet/kuberuntime/kuberuntime_manager.go` (master): `doBackOff` 2900-2931, the liveness kill 2061-2064.
- piscina 5.4.0 `dist/index.js`: the abort 391-396.
