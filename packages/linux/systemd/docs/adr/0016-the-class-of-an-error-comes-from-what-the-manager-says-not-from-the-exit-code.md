# The class of an error comes from what the manager says, not from the exit code

Tests changed on 2026-12-29 (#11961): of the tests that this document names, these stay: "a verb that needs a file names the unit that has none, or a mask, and any other failure stays a ProgramFailedError" in `src/unit-files.test.ts`; "a verb that fails rejects with the class that the manager gives for the unit, not for the exit code" in `src/unit.test.ts`; "a start and a reload that the system manager refuses to a user: PermissionDeniedError, with exit code 4 and 1 in its cause", "a unit with RefuseManualStart=yes, for root: ProgramFailedError, though its exit code 4 is the one of a refused user", "systemctl is not on the PATH: SystemdUnavailableError, whose cause is the ProgramNotFoundError", "no XDG_RUNTIME_DIR and no session bus: ManagerUnavailableError with the words of systemctl" in `src/systemctl.test.ts`; "trigger() of a unit that is missing, masked or refused rejects with the class of its cause" in `src/systemd-run.test.ts`; and "calendar() gives the text and the form of systemd, also for a time that never comes, and rejects with InvalidExpressionError for a text that is no expression", "timespan() gives microseconds and timestamp() gives an instant, and both reject with InvalidExpressionError" in `src/systemd-analyze.test.ts`. The others are deleted.

Superseded in part on 2026-12-26 (#10186) for the test of question 1. The class is `SystemdUnavailableError` when the start fails with the `ProgramNotFoundError` of `@zukhruf/process`, and no longer for each start that fails with `ENOENT`. A start also has that code when the folder of the calling program is deleted. The call then rejects with the `WorkingDirectoryError` of `@zukhruf/process`. A start has that code too when the machine has no `/bin/sh`, with which `@zukhruf/process` starts each program. The call then rejects with the `SpawnRefusedError` of `@zukhruf/process`, and #10662 asks whether a missing shell gets a class of its own there. The sentence "Each other answer leads to the next question" has an exception at question 1: a `StartError` that is no `ProgramNotFoundError` goes to the caller, and the package asks no other question.

Status: Accepted 2026-12-25 (backlog #10186).

Decision-makers: the session of #10186, from probes of a running systemd and from the source of systemd.

The package runs `systemctl` and other programs of systemd. When a program exits with a code that is not 0, the caller needs to know what to do next: install the unit, run as root, or start the user manager. The package has a class for each of these cases, as the `launchd` package does ([ADR 0007 of `@zukhruf/launchd`](../../../../macos/launchd/docs/adr/0007-an-error-has-its-own-class-when-the-caller-handles-it-differently.md)). This record decides how the package finds the class.

The exit code cannot give it. One code has many causes, and one cause has many codes. These codes come on systemd 259 and 263:

| Cause                                               | Verb     | Exit code | What holds the code                                                                                                                                   |
| --------------------------------------------------- | -------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| The unit does not exist                             | `start`  | 5         | `src/systemctl.test.ts`, "an unknown unit: ProgramFailedError with exit code 5"                                                                       |
| The unit does not exist                             | `enable` | 1         | `src/unit-files.test.ts`, "a verb that needs a file names the unit that has none, or a mask, and any other failure stays a ProgramFailedError"        |
| The manager refuses the unit file                   | `start`  | 1         | `src/unit.test.ts`, "a verb that fails rejects with the class that the manager gives for the unit, not for the exit code"                             |
| The unit is masked                                  | `start`  | 1         | `src/unit.test.ts`, "a verb that fails rejects with the class that the manager gives for the unit, not for the exit code"                             |
| The user has no permission, and no polkit runs      | `start`  | 4         | `src/systemctl.test.ts`, "a start and a reload that the system manager refuses to a user: PermissionDeniedError, with exit code 4 and 1 in its cause" |
| The user has no permission, and polkit refuses      | `start`  | 1         | A probe, and no test                                                                                                                                  |
| The unit has `RefuseManualStart=yes`, also for root | `start`  | 4         | `src/systemctl.test.ts`, "a unit with RefuseManualStart=yes, for root: ProgramFailedError, though its exit code 4 is the one of a refused user"       |

The probes ran on 2026-12-24 (#10186), on both versions. Their output is not in this repository, and none was kept for the probe with polkit. The images of the tests have no polkit.

A caller that gets "permission denied" for the last row runs the program as root, and gets the same failure again.

## Decision

After a failure, the package asks fixed questions in one order, and the first answer that decides the class ends them. For question 1, that answer is a no. For questions 2 and 3, it is a yes. For question 4, it is a no or a refusal. For question 5, it is a state that the call takes: a `LoadState`, or a word of `is-enabled` for a verb of `UnitFiles`. Each other answer leads to the next question. The exit code is a field of the error, and it selects no class. Three verbs of `systemd-analyze` are an exception, which comes after the list.

1. **Is the program there?** When its start fails with `ENOENT`, the class is `SystemdUnavailableError`.
2. **Did systemd refuse the caller?** The class is `PermissionDeniedError` when stderr has `: Access denied`, or a line in which systemd says that it may not connect to the manager. systemd writes these texts itself, and the package runs each program with `LC_ALL=C`.
3. **Is the code an answer?** When `systemctl` writes nothing to stderr, the error stays a `ProgramFailedError`, and `stdout` has the answer, such as `inactive`.
4. **Is the manager there?** The package runs `systemctl show --property=Version` once, on the same connection. When that fails, the class is `ManagerUnavailableError`. When that is refused, the class is `PermissionDeniedError`. Both keep the failure of the program that the caller ran.
5. **Does the manager have a usable unit?** `LoadState` of the unit gives the class: `not-found` is `UnitNotFoundError`, `masked` is `UnitMaskedError`, and `bad-setting` or `error` is `UnitRefusedError`.
6. **None of these.** The error stays a `ProgramFailedError`.

The exception is `calendar()`, `timespan()` and `timestamp()` of `SystemdAnalyze`. They ask only question 1. After that, each code that is not 0 is an `InvalidExpressionError`, whatever stderr says. The verb gives this class: systemd refused the text of the caller. The `ProgramFailedError` is its `cause`.

The program decides which of the questions 1 to 4 the package asks:

- **`systemctl` on a manager**: all four.
- **`systemd-run`, `systemd-mount`, `busctl`, and `startup()` and `fileDescriptors()` of `SystemdAnalyze`**: 1, 2 and 4.
- **`loginctl`**, which `UserManager.lingering()` runs: 1 and 2. It asks logind and not a manager, so a refusal is a `PermissionDeniedError`, and no failure is a `ManagerUnavailableError`.
- **`systemctl` on a tree or a disk image, and the other verbs of `systemd-analyze`**: only 1. They ask no manager. A text of the caller can come back on their stderr, and is no refusal. So `: Access denied` there gives no `PermissionDeniedError`.

Question 5 depends on the call:

- **A verb that needs the definition of the unit**, such as `start` or `clean`, takes each of the three classes.
- **A verb for what runs**, such as `stop` or `kill`, takes only `UnitNotFoundError`, and only when the unit is `not-found` and `inactive`. A unit can run after its file is gone, and then the file is not why the verb failed.
- **`wait`** does not ask.
- **A verb of `UnitFiles` that needs a file**, such as `enable`, asks `is-enabled` for each name. That gives `UnitNotFoundError` or `UnitMaskedError`. A mask gives no class for `disable`, because systemctl ignores a mask there.
- **`SystemdRun.trigger()`** asks about the unit that the trigger starts, and only when the job of the trigger failed.
- **`Manager.systemctl()`** knows no unit, so it does not ask.

## Considered Options

- **The exit code gives the class.** An earlier design of the package did this. It expected 6 for a unit file that the manager refuses, and the probes got 1. It gave `PermissionDeniedError` for each code 4, also to root.
- **Ask the manager before each verb.** The state can change between the question and the verb, and each call that works would pay for a second program. The package tries first and asks after a failure.
- **Read the cause from all the words on stderr.** The words can have another cause: `Failed to look up /x: Permission denied` is no refusal of the manager. So the package reads only the texts of question 2, and asks the manager for the rest.
- **Fixed questions after the failure.** This option was selected.

## Consequences

- The caller gets the same class from `start` and from `enable` for a unit that does not exist, though the codes are 5 and 1.
- Root gets a `ProgramFailedError` for a unit with `RefuseManualStart=yes`. Its `stderr` has the reason.
- When a unit that `start` requires does not exist, the error is a `ProgramFailedError`, because the unit of the call is loaded. `stderr` names the missing one.
- A failed call costs more programs: one asks for the manager, and then one asks for the unit, or one for each name in a verb of `UnitFiles`. A call that works costs none.
- The answer comes after the failure, so the state can change between them. In the first moments of a manager, a call can reject with a `ProgramFailedError` ("Connection refused") and not with a `ManagerUnavailableError`, because the manager began to listen before the question ([README, "Errors"](../../README.md#errors)).
- Question 2 depends on texts of systemd. When systemd changes one of them, the constant in `src/program.ts` changes too.
- A message never has the text of `stdout`, which can hold a journal with secrets. A caller reads that field on purpose.

## Confirmation

These tests run a real systemd 263 and 259, but for those marked "stand-in", which run a small program in place of `systemctl`:

- `src/unit.test.ts`:
  - "a verb that fails rejects with the class that the manager gives for the unit, not for the exit code"
  - "a verb for what runs names the unit only when it is not there, and another failure on a unit that runs with no file stays a ProgramFailedError"
  - "each verb that fails on a unit that is … and … rejects with the class for what the verb needs" (stand-in, four states)
  - "… on stderr is a PermissionDeniedError" and "… on stderr is a ProgramFailedError" (stand-in)
- `src/systemctl.test.ts`:
  - "systemctl is not on the PATH: SystemdUnavailableError, whose cause is the ProgramNotFoundError"
  - "the folder of the calling program is deleted: the WorkingDirectoryError of @zukhruf/process, and not SystemdUnavailableError"
  - "no /bin/sh on the machine: the SpawnRefusedError of @zukhruf/process, and not SystemdUnavailableError"
  - "a start and a reload that the system manager refuses to a user: PermissionDeniedError, with exit code 4 and 1 in its cause"
  - "a unit with RefuseManualStart=yes, for root: ProgramFailedError, though its exit code 4 is the one of a refused user"
  - "an answer that systemctl reads from the files with no user bus: ProgramFailedError, not ManagerUnavailableError"
  - "no XDG_RUNTIME_DIR and no session bus: ManagerUnavailableError with the words of systemctl"
- `src/manager.test.ts`: "with …, a program that does not reach the manager rejects with its own failure, and the manager is asked once more and no more" (stand-in).
- `src/unit-files.test.ts`: "a verb that needs a file names the unit that has none, or a mask, and any other failure stays a ProgramFailedError", and "a mask is why enable() and a disable-only preset() failed, and never why disable() or a preset() in another mode did" (stand-in).
- `src/systemd-analyze.test.ts`:
  - "calendar() gives the text and the form of systemd, also for a time that never comes, and rejects with InvalidExpressionError for a text that is no expression"
  - "timespan() gives microseconds and timestamp() gives an instant, and both reject with InvalidExpressionError"
  - "a text of the caller that systemd-analyze repeats is no refusal of permission"
- `src/systemd-run.test.ts`: "trigger() of a unit that is missing, masked or refused rejects with the class of its cause", and "trigger() of a missing unit names it only when the job of the trigger failed, and not when the name of the trigger is in use".
- `src/user-manager.test.ts`: "lingering() rejects when logind does not answer: PermissionDeniedError for a refusal of the bus, ProgramFailedError with no bus, and SystemdUnavailableError with no loginctl".

Mutation results: each of these mutants turned at least one of the tests of the package red:

- Question 2 without `Access denied`, without the refused connection, or with only `Permission denied` as its pattern.
- Question 3 gone.
- Question 4 never asked, asked two times, or with its own failure in place of the first one.
- Question 5 never asked by `SystemdRun.trigger()`, without `bad-setting`, or with `stop`, `kill`, `reset-failed`, `wait`, `freeze`, `thaw` or `set-property` in the wrong group.
- `link()` of `UnitFiles` with no question about a mask.

No mutant removed question 5 for all the verbs of a handle, or for all the verbs of `UnitFiles`. Of the verbs of a handle, only `reset-failed` had a mutant that never asks: it was in the group of `wait`.

The texts of question 2 are the same in the source of systemd at both tags:

- `: Access denied`: `_bus_error_message()` puts it in place of what the manager said (`src/libsystemd/sd-bus/bus-error.c`, v263 lines 577 to 581, v259 lines 580 to 584). When polkit wants a password, the text of the manager begins with the same words (`src/shared/bus-polkit.c`, v263 line 367, v259 line 332).
- The refused connection: `bus_log_connect_full()` (`src/shared/bus-util.c`, v263 lines 58 to 66, v259 lines 59 to 67).

The whole test target ran on 2026-12-26 on the source of zukhruf 2a5df6b5f, on one Linux machine with 32 cores that other work loaded: 2,280 tests in 46 files, and all passed. The run on all cores took 6 min 46 s (load average 11 at its start and 84 at its end). A second run, with the test processes pinned to four cores (`taskset -c 0-3`), took 16 min 53 s (load average 84 at its start and 32 at its end). The containers of the tests were not pinned and used all cores, so this is not the time of a machine with four cores.
