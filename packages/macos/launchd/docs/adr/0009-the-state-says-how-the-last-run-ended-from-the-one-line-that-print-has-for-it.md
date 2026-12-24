# The state says how the last run ended, from the one line that print has for it

Status: Accepted 2026-12-25.

Decision-makers: an agent of the context-compiler session cb461fc2, on the kinds and the lines, from the probes below; the owner gave the go for the change ("You do it").

`state()` gave `lastExitStatus: number | undefined`, from the line `last exit code` ([ADR 0006](./0006-the-state-of-one-service-comes-from-print-and-only-two-of-its-lines.md)). `undefined` had three meanings: no run has ended, a process signal ended the run, or macOS ended the run. Thus a host could not tell a first start from a crash. context-compiler found it: its page must say how the background job stopped. How the last run of a service ended is a fact of launchd's own domain, with or without that host.

ADR 0006 read only two lines for one reason: `print` "is NOT API" (launchctl(1), lines 222-224), and each line that the package reads is one more line that a macOS release can change. That reason stays. But the missing lines had a cost that the rule did not count: a value that looks like "never exited" for a crash.

What `print` shows on macOS 27.2.1 (26B131), each from a throwaway agent, or from a service of Apple that was only read:

| The last run                                             | The line at the top level                                                           |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| No run, or the first run still runs                      | `last exit code = (never exited)`                                                   |
| `exit 0`, `exit 3`, `exit 137`                           | `last exit code = 0`, `= 3`, `= 137`                                                |
| `exit 64`, `exit 78`                                     | `last exit code = 64: EX_USAGE`, `= 78: EX_CONFIG`                                  |
| A program that does not exist, or a file that cannot run | `last exit code = 78: EX_CONFIG`                                                    |
| `kill -KILL $$`, `kill -ABRT $$`, `kill -7 $$`           | `last terminating signal = Killed: 9`, `= Abort trap: 6`, `= EMT trap: 7`           |
| A program that changed after it was signed               | `last exit reason = OS_REASON_CODESIGNING`                                          |
| A program with no signature                              | `last exit reason = OS_REASON_EXEC`                                                 |
| A program whose library is missing                       | `last exit reason = OS_REASON_DYLD`                                                 |
| `com.apple.progressd`, which macOS ended to free memory  | `last exit reason = JETSAM_REASON_MEMORY_IDLE_EXIT`, and `last jetsam exit details` |

- Each of the 997 services of `gui/501`, `user/501` and `system` that `print` showed had exactly one of the three lines `last exit code`, `last terminating signal` and `last exit reason`.
- launchd keeps the line of the run before while the next run is alive. A bootout forgets it.
- `strings -a /sbin/launchd` lists each form of the three lines. Beside the forms above it has `last exit code = (abandoned)`, `(failed reap)` and `(extension watchdogged)`. No service showed one of them.

## Decision

`ServiceState` has `lastExit: LastExit` in place of `lastExitStatus`, for a service that is loaded. `LastExit` is a discriminated union with one kind for each thing that `print` separates: `never exited`, `code` with the number, `signal` with the number, `system` with launchd's reason, and `unknown`.

The package reads the three lines above and `pid =`, and no other line. The reads are safe on output that is not API, for these reasons:

- **An unknown form has its own kind.** `never exited` comes only from the text `(never exited)`. When a macOS release changes or drops a line, `lastExit` is `unknown`, never a false "never exited" or a false code.
- **A change of these lines touches nothing else.** `not loaded` comes from the exit code 113, and `running` from `pid =`, as before. `install()` reads only whether the service is loaded.
- **Each line is matched whole, at the top level.** The line starts with one tab, as ADR 0006 says. A code is a number, alone or with its name after a colon, as `78: EX_CONFIG`. Other text after the number, such as `0x9`, gives `unknown`, not the code 0.
- **The tests on the macOS runner read the real `print`** ([root ADR 0005](../../../../../docs/adr/0005-a-project-that-needs-macos-runs-its-targets-on-a-macos-runner.md)). They cover `never exited`, a code and a signal. No test covers `system` or `unknown`: a change of `last exit reason` shows as `unknown`, not as a red test.

## Considered Options

- **Keep `lastExitStatus`, and add a field for the signal and a field for the reason.** Then a value with a status and a signal compiles, and a caller must know that three empty fields mean "never exited".
- **`lastExit` is `undefined` for a service that never exited.** `undefined` would again hide two facts: that no run ended, and that the package found no line.
- **No `unknown` kind, and an error for a form that the package does not know.** `state()` would then reject, and `install()` with it, for a line that `install()` does not use.
- **The name of the signal, such as `SIGKILL`, as Node.js gives it.** launchd prints the number and a sentence. Node.js has no name for signal 7 on macOS, so a name needs one more case. `kill()` takes the number too.
- **A union of the known reasons.** launchd's binary has more reasons than a probe can show, and the list belongs to Apple. The reason stays a string.
- **A kind for a program that cannot start.** `print` shows `78: EX_CONFIG` for a file that is missing or not executable, and for a program that exits with 78. The package does not invent the difference. For the other causes, `print` has a reason, so the kind is `system`.
- **The legacy `list <label>`, which Apple keeps stable.** It cannot name a domain (ADR 0006), and it shows `9` for a jetsam exit, so it cannot separate a signal from the system.

## Consequences

- `lastExitStatus` is gone, with no alias. A caller reads `lastExit.kind`.
- `state()` still runs `launchctl print` one time and no other process. It works in a macOS sandbox, where `/bin/ps` does not start.
- A signal does not say who sent it. A requested stop, such as `kickstart({ kill: true })`, has the same kind as a crash.
- `(abandoned)`, `(failed reap)` and `(extension watchdogged)` give `unknown`. Their names come from the strings of `/sbin/launchd` only, so no probe shows what they mean.

## Confirmation

- `src/service/service.test.ts` asserts, on the real launchd, `never exited`, the codes 0, 1, 3, 7 and 9, signal 15, and the code of the run before while the next run is alive.
- A probe through the built package on macOS 27.2.1 gave the matching kind for `exit 0`, `exit 3`, SIGKILL, SIGABRT, a missing library, a broken signature, a missing program, a run after a SIGKILL, and a load after a bootout. Under `sandbox-exec -p '(version 1)(allow default)'`, `state()` gave the same answer, and `/bin/ps` failed with "Operation not permitted".
- Homebrew reads only the number after `last exit code =` (`formula_wrapper.rb:503`). systemd and Kubernetes keep the code, the signal and the reason apart: `ExecMainCode`, `ExecMainStatus` and `Result` (org.freedesktop.systemd1(5)), and `exitCode`, `signal` and `reason` of `ContainerStateTerminated` (`core/v1/types.go`).
