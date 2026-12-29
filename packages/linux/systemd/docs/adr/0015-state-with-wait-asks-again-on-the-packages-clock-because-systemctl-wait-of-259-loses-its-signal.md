# `state()` with `wait` asks again on the package's clock, because `systemctl --wait` of 259 loses its signal

Tests changed on 2026-12-29 (#11961): of the tests that this document names, these stay: "state() of a manager that starts is `starting`, and with `wait` it resolves when the start is over" in `src/manager-state.test.ts`; and "Manager.state() with `wait` that is aborted between two looks rejects at once with the reason of its signal" in `src/manager.test.ts`. The others are deleted.

Status: Accepted 2026-12-25 (backlog #10186).

Decision-makers: the session of #10186, from the measurement below.

`Manager.state()` says in which state a manager is, such as `starting` or `running`. With `wait: true`, it resolves when the start of the manager is over. systemctl has a feature for this: `systemctl is-system-running --wait` (systemctl(1), `is-system-running`). Other waits of this package use the option of the program: `start({ wait: true })` of a unit runs `systemctl start --wait` (`src/unit.ts`). The first form of `state({ wait: true })` also used `--wait`.

On systemd 259, that feature can wait for ever. We ran systemctl alone, with no code of the package, against a user manager through `--user --machine=runner@.host`. The start of the manager ended 1 s after the command began:

| systemctl | Did not return in the 6 s after the start ended |
| --------- | ----------------------------------------------- |
| 259       | 40 of 40 runs                                   |
| 263       | 0 of 40 runs                                    |

In a second set of runs, the probe let the start end just before it ran `systemctl`, and 0 of 40 runs hung on each version. The unit that held the start looked every 50 ms if it could end. The probe did not check that the start was over when `systemctl` asked. The way to the manager also matters. Over the bus, `--user` hung in 10 of 10 runs on 259 and in 0 of 10 on 263. Over the private socket of systemd, it hung in 0 of 10 on each. We watched each of these runs by connection for 5 s after we let the start end.

The cause is in the source of systemctl. With `--wait`, systemctl waits for the signal `StartupFinished` of the manager. On the bus, a manager sends its signals only while at least one client has called `Subscribe()` (org.freedesktop.systemd1(5), `Subscribe()`). systemctl 263 calls `Subscribe` before it reads the state ([`src/systemctl/systemctl-is-system-running.c` at v263](https://github.com/systemd/systemd/blob/v263/src/systemctl/systemctl-is-system-running.c#L64-L83), lines 64 to 83). The [same file at v259](https://github.com/systemd/systemd/blob/v259/src/systemctl/systemctl-is-system-running.c#L46-L61) adds its match for the signal in lines 46 to 61, and has no call of `Subscribe`.

A caller that gives no `signal` would thus wait for ever, with no message.

## Decision

`state({ wait: true })` does not use `--wait`. It runs `systemctl is-system-running` again, 50 ms after each answer, until the state is not `initializing` or `starting`. It then resolves with that state.

- **This call does not use the option of the program, on purpose.** `start()`, `restart()` and `kill()` with `wait: true` give `--wait` to systemctl. The reason for the difference is the measurement: 40 of 40 runs hung on 259, and 0 of 40 on 263.
- **The two states are the ones that `--wait` waits out.** The condition in `verb_is_system_running()` is the same in the two versions: line 72 at v259 and line 96 at v263.
- **There is one path.** The code checks no version and no connection.
- **The wait runs on `SystemdOptions.clock`,** through `poll()` of `@zukhruf/async`.
- **There is no deadline.** In two cases, the call rejects before the start is over. When the `signal` of the caller aborts, the call rejects with the reason of that signal. When a look fails, the call rejects with the error of that look, such as a `ManagerUnavailableError` when the manager went away.
- **A manager that begins to stop while it starts also ends the wait.** The call then resolves with `stopping`, because `manager_state()` of systemd looks at `shutdown.target` before it looks whether the start is over ([v263, lines 5003 to 5016](https://github.com/systemd/systemd/blob/v263/src/core/manager.c#L5003-L5016), [v259, lines 4608 to 4621](https://github.com/systemd/systemd/blob/v259/src/core/manager.c#L4608-L4621)). `src/manager-state.test.ts` shows it with a real manager on 263 and 259.
- **The call can also resolve with `unknown`.** This happens when `systemctl` loses the manager during a look, and the manager answers the `systemctl show` that follows. A test shows it on systemd 263 and 259.

## Considered Options

- **Keep `--wait`, name the limit of 259 in the README, and give the test one form for each version.** The call would still hang with no message, and each caller would need a check of the version.
- **Use `--wait` on 263, and ask again on 259.** This puts the check of the version in the package. It makes two paths for one answer, and the second path is correct on both versions.
- **Ask again on each version and each connection.** This option was selected.

## Consequences

- While the manager starts, each look is one short `systemctl`, about 20 in a second at most. Over `--host=`, each look is a connection of ssh.
- A caller that wants a limit gives a `signal`, such as `AbortSignal.timeout(60_000)`.
- `wait` waits for the end of a start, and not for a manager to be there. In the first moments of a manager, the call can reject with a `ProgramFailedError` ("Connection refused"). The README says so under "Errors".
- Not probed with `wait`: the state `maintenance`, a call in a chroot, and a connection with `--host=`.

## Confirmation

- `src/manager-state.test.ts`, on systemd 263 and 259: "state() of a manager that starts is `starting`, and with `wait` it resolves when the start is over". In this test, the start ends 1 s after the wait began. With `--wait`, an earlier form of it hung in 15 of 60 fresh machines on 259, and in 0 of 60 on 263. A run counted as hung when its program had not ended after 25 s.
- `src/manager-state.test.ts`, on the same two: "state() with `wait` also waits while the manager is `initializing`, and gives the state after the start, such as `degraded`".
- `src/manager.test.ts`: "Manager.state() with `wait` rejects with the reason of its signal, aborted before the call or while systemctl runs, and leaves no systemctl".
- Measurements of the built package, with a fresh machine for each run: the program of each of the two `manager-state` tests passed in 20 of 20 runs on 259 and in 20 of 20 on 263. For a manager that was up, `state({ wait: true })` gave `running` in 4 to 16 ms on 259 and in 3 to 12 ms on 263 (four connections, one run each).
- `src/manager-state.test.ts`, on systemd 263 and 259: "state() with `wait` resolves with `stopping` when the manager begins to stop before its start is over". A user manager starts `exit.target` while a oneshot service holds its start.
- `src/manager-state.test.ts`, on systemd 263 and 259: "state() with `wait` rejects with the error of a look that fails, such as ManagerUnavailableError when the manager is gone". The process of a user manager is killed while the call waits for its start.
- `src/manager-state.test.ts`, on systemd 263 and 259: "state() with `wait` resolves with `unknown` when a look loses the manager and the question after it reaches the manager that came back".
- `src/manager.test.ts`: "Manager.state() with `wait` that is aborted between two looks rejects at once with the reason of its signal". Its clock has timers that never fire.
- Mutants, each caught by a test above:
  - `--wait` back in the arguments: red on 259 and green on 263.
  - The wait gives back the first answer.
  - `starting` is not waited out.
  - `initializing` is not waited out.
  - `degraded` is also waited out.
  - No `signal` at all.
  - The `signal` taken from only the program.
  - The `signal` taken from only the poll. The program still has it, so the wait ends at the next `systemctl`, at most one interval later. The test with the clock whose timers never fire catches it.
  - `unknown` is no known state, or it counts as a state of the start.

The whole test target ran on 2026-12-26 on the source of zukhruf 2a5df6b5f, on one Linux machine with 32 cores that other work loaded: 2,280 tests in 46 files, and all passed. The run on all cores took 6 min 46 s (load average 11 at its start and 84 at its end). A second run, with the test processes pinned to four cores (`taskset -c 0-3`), took 16 min 53 s (load average 84 at its start and 32 at its end). The containers of the tests were not pinned and used all cores, so this is not the time of a machine with four cores.
