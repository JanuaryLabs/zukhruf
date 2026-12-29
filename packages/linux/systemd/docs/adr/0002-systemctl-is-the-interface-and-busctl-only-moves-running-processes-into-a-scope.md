# `systemctl` is the interface, and `busctl` only moves running processes into a scope

Tests changed on 2026-12-29 (#11961): of the tests that this document names, these stay: "scope() moves processes that run into a scope that ends with the last of them", "scope() waits until its job is over, and a signal ends the wait", "scope() with a process of another user rejects, and the scope is failed with the processes that the manager moved" in `src/busctl.test.ts`; and "start() resolves when the program of a oneshot ended, `noBlock` when the job is in the queue, and `wait` when a service has stopped again", "wait() resolves when the unit has stopped, also when its program failed" in `src/unit.test.ts`. The others are deleted. Most of them run on 263 only.

Status: Accepted 2026-12-25 (backlog #10186).

Decision-makers: the session of #10186, on `systemctl` as the interface; Ezz, on 2026-12-24, on two splits that the evidence did not decide. The session asked "May @zukhruf/systemd call busctl for the one job only D-Bus can do: put running processes into a scope?" and he picked the option "Yes". It asked "Should a caller get each change of a unit pushed to it? That needs a D-Bus client as a dependency." and he picked the option "No".

A program can drive a manager of systemd in two ways. It can run the programs of systemd, such as `systemctl`, or it can call the manager over D-Bus (org.freedesktop.systemd1(5)). Node.js has no D-Bus client of its own, so the second way needs a dependency.

The programs do almost all that this package needs. Two things are left:

- **A scope for processes that run already.** systemd.scope(5) says that scopes "are only created programmatically using the bus interfaces of systemd", and names `systemd-run --scope` as the way to launch a command in a new one. That starts a new program. It does not take processes that run.
- **A push of each change of a unit.** A client gets the signals of the manager only after it calls `Subscribe()`, and only while its connection stays open (org.freedesktop.systemd1(5)).

## Decision

The package runs the programs of systemd, and `systemctl` is its interface to a manager. It has no D-Bus client.

- **It reads facts with `show`.** systemctl(1) says that `show` "is intended to be used whenever computer-parsable output is required". `Manager.show()` and the `show()` of each handle ask for properties by name. The lists of units, unit files and machines come from `--output=json`.
- **`busctl` is for one call only: `Busctl.scope()`.** It calls `StartTransientUnit` with the PIDs. `busctl` comes with systemd, so this adds no dependency. Each other thing goes through `systemctl` or another program of systemd: also a limit for the new scope (`Scope.setProperties()`), and the wait for its job (`systemctl show`).
- **No change of a unit is pushed.** `state()`, `start({ wait: true })` and `wait()` say whether a unit is done.

## Considered Options

- **The programs of systemd, with `busctl` for one call.** This option was selected.
- **D-Bus through a dependency.** go-systemd does this in Go. In Node.js, `@balena/systemd` 0.5.11 is a native addon in Rust, and its README lists four methods of the manager: `GetUnit`, `StartUnit`, `StopUnit` and `RestartUnit`. A D-Bus client gives a second interface to the same manager, and `systemctl` already does the work.
- **D-Bus as a second implementation behind the same classes.** The caller gets nothing new from it, and each behavior would need its proof two times.
- **No `busctl` at all.** The package could then not put running processes into a scope. Ezz picked "Yes".
- **`Manager.changes()`, which pushes each change of a unit.** It needs a connection that stays open, and thus a D-Bus client as a dependency. Ezz picked "No".
- **The JSON socket of systemd, `io.systemd.Unit`.** In systemd 263 it can start a scope with `PIDs` and stream changes (read, not run). In 259, which the package supports, it has only the method `List`.

## Consequences

- Each call that asks a manager starts at least one program. A few methods ask none and start none: `SystemManager.folder()` gives a constant, and `SystemdRun.command()` gives the words of a command. `Busctl.scope()` starts one `busctl`, and then `systemctl show` again every 50 ms until the job of the scope is over, because `busctl` answers before the manager moves the processes. The wait has no deadline: the `signal` of the caller ends it, and so does a `systemctl show` that fails, with its error. A scope that is gone after its job counts as moved, also when the manager never started it.
- A caller that wants to follow a unit asks again with `state()`. It can miss a state that comes and goes between two looks.
- `wait()` needs systemd 263. On 259 it rejects with a `ProgramFailedError`. `start({ wait: true })` works on both.
- The package depends on the text that the programs print. `list-jobs` prints columns also with `--output=json`, so `Jobs` reads the columns.
- `Busctl` takes each connection that `Manager` takes, because `busctl` has the same options for it.
- **Open: may the package read properties with `busctl get-property`?** For a service with a quota or accounting key, such as `StateDirectoryQuota`, `systemctl show` fails until the folder of the key is there. So `state()` and `install()` reject. A read through `busctl` would widen the use that this record allows. Backlog #10663 has the question, and it is not decided. Until then, the README names the limit under "What an install does not promise". Decided on 2026-12-26 by Ezz ("README limit"): the package does not read properties through `busctl`, and the README names the limit (#10663, done).

## Confirmation

- `package.json` has four dependencies, all of them packages of this repo, and no D-Bus client. In the shipped code, only `src/busctl.ts` runs `busctl`. Two test files, `src/drop-in-file.test.ts` and `src/render.test.ts`, also run it themselves, to load a unit and to read its properties from the bus.
- `src/busctl.test.ts`, each on systemd 263 and 259:
  - "scope() moves processes that run into a scope that ends with the last of them", with `--user` and with `--system`.
  - "scope() with a process that is gone moves none, and a name that is in use rejects".
  - "scope() waits until its job is over, and a signal ends the wait".
  - "scope() with a process of another user rejects, and the scope is failed with the processes that the manager moved".
- `src/connection.test.ts`: the tests of `--host=`, `--machine=<user>@.host` and `--capsule=` also run `busctl`.
- `src/unit.test.ts`:
  - "start() resolves when the program of a oneshot ended, `noBlock` when the job is in the queue, and `wait` when a service has stopped again", on 263 and 259.
  - "wait() resolves when the unit has stopped, also when its program failed", on 263.
  - "wait() is unknown to a systemd before 263, and rejects with ProgramFailedError", on 259.
- Mutants of `src/busctl.ts`: 14, and a test catches each. Among them are a call with only the first PID, one read of the job in place of the wait, and no `ProcessesNotMovedError`. In the first round, the mutant with no `signal` only ran into the time limit of the test. The wait in that test then got a limit of its own, and an assertion now catches the mutant.
- Tools that run `systemctl`:
  - Homebrew: [`services/system/systemctl.rb`, lines 40 to 54](https://github.com/Homebrew/brew/blob/85fe47908f50f30bcad3261d6a82ed75756deb20/Library/Homebrew/services/system/systemctl.rb#L40-L54).
  - kardianos/service: [`service_systemd_linux.go`, lines 314 to 316](https://github.com/kardianos/service/blob/99070899946d7ab341109f83b7c9fb941a118be0/service_systemd_linux.go#L314-L316).
  - Rust service-manager: [`src/systemd.rs`, line 213](https://github.com/chipsenkbeil/service-manager-rs/blob/91a85f078c47146aef41215809c6405541c13d38/src/systemd.rs#L213).
  - systemd-ts: [`src/main/systemctl.ts`, lines 22 to 29](https://github.com/jeremybanka/systemd-ts/blob/7fda37d61e16b4648420e8868630975d8e7cac46/packages/systemd-ts/src/main/systemctl.ts#L22-L29).
- Tools that use D-Bus:
  - go-systemd, with the client `godbus`: [`dbus/methods.go`, lines 24 and 195](https://github.com/coreos/go-systemd/blob/cdc130ba8d822c9f9ac1afa268804c1faf0f7157/dbus/methods.go#L195).
  - `@balena/systemd` 0.5.11, with the crates `zbus` and `neon`: [`README.md`, lines 16 to 21](https://github.com/balena-io-modules/systemd/blob/ef70243b21c0c91eddf4c8fc300797cccba29121/README.md?plain=1#L16-L21) (the four methods) and [`Cargo.toml`, lines 17 to 29](https://github.com/balena-io-modules/systemd/blob/ef70243b21c0c91eddf4c8fc300797cccba29121/Cargo.toml#L17-L29).
- The JSON socket, in the source of systemd: `src/shared/varlink-io.systemd.Unit.c` of [v259](https://github.com/systemd/systemd/blob/v259/src/shared/varlink-io.systemd.Unit.c#L1013) (line 1013, only `List`) and [v263](https://github.com/systemd/systemd/blob/v263/src/shared/varlink-io.systemd.Unit.c#L1985) (lines 1985 and 2023), and [`src/core/varlink-scope.c` of v263](https://github.com/systemd/systemd/blob/v263/src/core/varlink-scope.c#L119) (line 119, `PIDs`).

The whole test target ran on 2026-12-26 on the source of zukhruf 2a5df6b5f, on one Linux machine with 32 cores that other work loaded: 2,280 tests in 46 files, and all passed. The run on all cores took 6 min 46 s (load average 11 at its start and 84 at its end). A second run, with the test processes pinned to four cores (`taskset -c 0-3`), took 16 min 53 s (load average 84 at its start and 32 at its end). The containers of the tests were not pinned and used all cores, so this is not the time of a machine with four cores.
