# The class `Manager` knows no unit type, and a handle's type says which connection it has

Tests changed on 2026-12-29 (#11961): of the tests that this document names, these stay: "setProperties() changes a service that runs, and a reload keeps each value and each reset, with `runtime` and without it" in `src/unit.test.ts`; "the verbs of a scope reach its processes, and state() says how it is" in `src/scope.test.ts`; "state() gives the next time of a monotonic timer on CLOCK_MONOTONIC, also after more than a year, and both times of a timer with both" in `src/timer.test.ts`; and "a start and a reload that the system manager refuses to a user: PermissionDeniedError, with exit code 4 and 1 in its cause" in `src/systemctl.test.ts`. The others are deleted. No test shows any more what a handle does not have, or what does not compile.

Status: Accepted 2026-12-25 (backlog #10186).

Decision-makers: Ezz, who asked that the design be composable, extensible and pluggable (2026-12-24: "make sure to comply with house roubles and make sure the design is composabpe and estensiple and plugable"); the session of #10186, on the classes and types that do it.

A program uses the package to start, stop and read units. Two facts of systemd decide the shape of the objects for that:

- **There are 11 unit types, and they do not take the same verbs.** systemd.unit(5), "Description", lists the types. A service has a main process, a scope cannot be started by its name, and a start of a device only waits for the hardware. An object with every verb for every unit would offer calls that systemd always refuses.
- **Some verbs work only over some connections.** systemd does `bind` and `mount-image` only in the system manager: "Adding bind mounts at runtime is only supported by system manager". `systemctl cat` reads the files of this machine, so it refuses each transport: "Cannot remotely cat units."

A caller can know both facts before the program runs. So the compiler can refuse the wrong call.

## Decision

**The class `Manager` has no method and no branch for a unit type. Each unit type has a handle, which takes a manager and a name. The connection of the manager is a type parameter of the handle, and a method that needs a certain connection says so in its `this` type.**

```ts
const system = new Manager(['--system'], options);
const user = new Manager(['--user'], options);

await new Service(system, 'a.service').bind('/etc/hostname');
await new Service(user, 'a.service').bind('/etc/hostname'); // does not compile
```

- **`Manager<C>` holds a connection and runs `systemctl`.** Its other methods are about the manager itself, such as `reload()` and `units()`. `systemctl()` is public, because the handles, `Jobs`, `UnitFiles`, `ManagerEnvironment` and `ManagerSettings` ask their questions through it.
- **A handle holds a manager and a name, and no state.** `UnitView` has what is true of each unit: `state()`, `show()`, `related()`, `cat()` and `setProperties()`. `StartableUnit` adds the verbs of a unit that a caller can start, and `ProcessUnit` those of a unit that starts processes. `Service`, `Timer` and the others add what only their type has. `Scope` and `Device` extend `UnitView` directly, so they have no `start()`.
- **`setProperties()` is declared once, in `UnitView`, for the two keys that systemctl takes for each unit type.** So each handle has it, also `Unit`. The handles of the types with limits, `Service`, `Socket`, `Mount`, `Slice` and `Scope`, override it with a wider argument. [ADR 0005](./0005-a-type-refuses-what-it-can-say-systemd-reports-what-it-reports-and-a-rangeerror-stops-a-value-that-systemd-would-lose-or-fail-on-without-naming-its-key.md) says which keys each unit type takes.
- **`Unit` is the handle for a type that the caller does not know.** Its `state()` gives only what each unit has. It takes no type parameter for the state.
- **The `this` type names the connection.** `Service.bind()` and `Service.mountImage()` need a `Service<SystemConnection>`. `cat()` needs an `OwnConnection`, which is `['--user']` or `['--system']` with no transport. `Manager.machines()` uses the same means, and needs `['--system']` alone.
- **`--user` with `--host=` is no `Connection`.** `systemctl` refuses the pair, so no manager can have it.
- **An install takes a name and a text.** `UnitFile` is an interface with a `name`, a `text` and a `manager`, which is the manager kind. The unit file classes give one, and a class of the caller can too.
- **What `systemctl` works on is an interface, `Systemctl`.** `Manager`, `UnitFileTree` and `DiskImage` implement it, and `UnitFiles` takes any of them.

## Considered Options

- **`manager.service(name)` and `manager.timer(name)`.** Each new unit type would change the class `Manager`, and `Manager` would import every handle.
- **Static constructors, such as `UserManager.connect(options)`.** The lint rule `zukhruf/no-static-method` reports them ([ADR 0020 of `@zukhruf/eslint`](../../../../eslint/docs/adr/0020-no-static-method-is-a-warning-until-the-packages-move-off-their-statics.md)). A manager opens nothing, so a constructor is enough.
- **One class with every verb, and the unit type as a string.** go-systemd does this. The compiler could then refuse no verb and no property for a type.
- **`Unit` as the base class, with the state as a free type parameter.** A caller could name a state that `state()` never gives, such as `Unit<'a.service', LoadedTimer>`.
- **A class `SystemService` beside `Service`.** That is two classes for one unit type, and `cat()`, which each handle has, would need a second class for every type. One type parameter covers both cases.
- **A check of the connection when the program runs.** The error would come later than the one of the compiler, and it would only repeat the refusal of systemd.
- **A registry of unit types.** Nothing in the package has to find a handle from the suffix of a name.
- **An input for the program that runs `systemctl`.** Its transports are options of the local `systemctl`, and `Connection` has them. Only the tests would give another one.

## Consequences

- **A twelfth unit type of systemd is mostly new code:** a unit file class, a handle and its state. The lists of types get a line: `UNIT_TYPES` in `src/names.ts` and `TypeSections` in `src/drop-in-file.ts`. For a type with a section of its own, `scripts/directives.ts` gets its manual page in `SOURCES` and its groups of keys in `SECTIONS`, and the script then writes the keys. A type that systemctl takes limits for also gets a line in `LIVE_SECTIONS` in `src/unit.ts`, and its handle overrides `setProperties()`. A type with no limits needs neither. `src/index.ts` exports the new classes and types. `src/manager.ts` changes in one type only, the union of sub states that the filter of `units()` takes.
- **Only the class `Manager` knows no unit type. The install of a local manager does know some.** `src/local-manager.ts` treats a socket, a timer, a slice and a target in their own way, because systemd does.
- **A caller can write a handle, a unit file and a place outside the package.** Such a handle extends `Unit`, because `UnitView`, `StartableUnit` and `ProcessUnit` are exported as types only. It cannot be for a unit type that the package does not know: `UnitName` and the constructor refuse the suffix.
- **A connection that the compiler does not know is refused.** For a `Service<Connection>`, `bind()` does not compile. The caller has to keep the exact type of the connection.
- **The type says nothing about rights.** A user who is not root can make a `Manager(['--system'])`. A call that only reads, such as `state()`, works. One that changes something, such as `start()`, rejects with a `PermissionDeniedError`, unless a rule of polkit allows it. The part about polkit is read, not run: the images of the tests have no polkit.
- **`Unit` has the verbs of a unit that can start, but two of them do not compile for a name whose type is a scope.** These are `restart()` and `reloadOrRestart()`, and their `this` type says so. systemd 263 and 259 refuse both for a scope that runs and for one that failed: "Job type restart is not applicable for unit a.scope." The other verbs compile. systemd does not refuse `start()`, `tryRestart()` and `tryReloadOrRestart()` each time. For a scope that runs, `start()` changes nothing, and with `wait` it resolves when the scope ends. For a scope that failed, the two `try` verbs do nothing. `isolate()` compiles too: systemd 263 and 259 isolate a scope that runs and has `AllowIsolate=yes`, from `systemd-run --scope -p AllowIsolate=yes` or from a drop-in (one probe on each version, in the user and in the system manager). The scope runs on, and a service that ran beside it stopped. By the source (`shall_stop_on_isolate()` in `src/core/transaction.c`; read, not run), a unit with `IgnoreOnIsolate=yes` stays, and that is the default of a scope, a slice and a device. `CanIsolate` says `no` all the same, because systemd starts a scope only once. Without `AllowIsolate=yes`, systemd refuses: "Operation refused, unit may not be isolated." A test shows it in the user manager, on both versions: `src/scope.test.ts`, "isolate() of a scope with AllowIsolate=yes leaves it running and stops a service beside it".
- **Code that is generic over the name cannot call these two verbs.** `<N extends UnitName>(unit: Unit<N>) => unit.restart()` does not compile, and neither does `this.restart()` in a class `Mine<N extends UnitName> extends Unit<N>`. The way out is to hold the unit as a plain `Unit`. A name of the type `UnitName` compiles, because it can be another unit. When it is a scope at run time, the refusal comes from systemd.
- **For a device, each verb of `Unit` compiles.** `start()` only waits for the hardware, and in a container systemd refuses it: "not supported on this system". The probes of the verbs had only a device that is not there. For it, systemd 263 and 259 refused `restart` and `reload-or-restart` with the same words as for a scope. For a device that is there, nobody probed these two, so the type does not refuse them.
- **The type of `setProperties()` does not stop each limit.** TypeScript compares the parameters of methods in both directions ([`strictFunctionTypes`](https://www.typescriptlang.org/tsconfig/#strictFunctionTypes)). So a `ProcessUnit`, a `Unit` or a `Timer` fits where a `Pick<Service, 'setProperties'>` is asked, and a limit can reach a handle that takes none. The call is then a `RangeError` before systemctl runs. No test has this assignment.
- **A state must be right over each connection, so `Timer.state()` computes no time.** `nextElapse.calendar` is an instant on the wall clock of the machine of the manager, and `nextElapse.monotonic` is a reading of its CLOCK_MONOTONIC. `systemctl list-timers` makes one time of the two, with the clocks of the machine that asks. Over `--host=` that is wrong by the difference in uptime. An instant from `ActiveEnterTimestamp` and `ActiveEnterTimestampMonotonic` would be wrong after a sleep of that machine, or a change of its clock.

## Confirmation

The tests, in `src/`. A line with `@ts-expect-error` fails the type check when the call compiles:

- `service.test.ts`, "a call that systemd refuses for each service does not compile": `bind()` and `mountImage()` with a user manager.
- `unit.test.ts`, "a job option that systemctl refuses or ignores for a verb does not compile": `cat()` over `--host=`, `--machine=` and `--capsule=`.
- `unit.test.ts`, "a state, a property and a relation that the handle does not give do not compile": a `Unit` with the state of another type, as the second and as the third type argument.
- `manager-state.test.ts`, "a call that systemctl would refuse or misread does not compile": `machines()` with a user manager, over `--host=` and over `--machine=`.
- `systemctl.test.ts`, "the user manager of another host does not compile, because systemctl refuses it".
- `device.test.ts`, "a device has no verb: a start and a stop only wait for the hardware", and `scope.test.ts`, "a scope has no verb that systemd refuses for each one, and an option that it refuses does not compile". The tests of the socket, path, automount, swap, slice and target handles have the same check of their verbs.
- `scope.test.ts`, "a restart of a Unit whose name is a scope does not compile, and one of a name that can be another unit does". It also has the calls that must compile: `start()` with `wait`, `tryRestart()` and `stop()` of a scope. "the verbs of a scope reach its processes, and state() says how it is" has the refusal of both verbs by systemd 263 and 259.
- `unit.test.ts`, "systemctl takes each key that the type of Unit.setProperties() has", with the same for each other handle, on systemd 263 and 259. "a limit of a Unit does not compile, also for the name of a service", and in `swap.test.ts`, "a unit that can be a swap takes a description and markers, and a limit of it does not compile", for a `ProcessUnit`.
- `unit.test.ts`, "setProperties() of a handle with no limits refuses a limit that its argument hides, before it calls systemctl".
- `timer.test.ts`, "state() gives the next time of a monotonic timer on CLOCK_MONOTONIC, also after more than a year, and both times of a timer with both", on systemd 263 and 259.
- `unit-files.test.ts`, "a user reads the unit files of the system manager, and a change is a PermissionDeniedError", and `systemctl.test.ts`, "a start and a reload that the system manager refuses to a user: PermissionDeniedError, with exit code 4 and 1 in its cause", both on systemd 263 and 259. The read in the first one is `UnitFiles.state()`. `unit.test.ts`, "a user reads the state of a unit of the system manager, and cannot start it", has `Unit.state()`, on both too.

The mutants of the handles: 161 ran. 151 were caught, 7 survived, and 3 failed only by the time limit of the test. New assertions then caught those 3 and 4 of the 7. Of the last three, two change no result, and one is in a test helper. For this decision:

- `cat()` with a `LocalConnection`, and `Unit` with a free type parameter for its state or its properties: caught. The state as a third parameter was one of the 7, and is caught now.
- `machines()` without its `this` type, from the mutants of the managers: caught.
- `bind()` and `mountImage()` without their `this` type, one mutant for each, from a later round: the type check caught both.

Measurements:

- A probe on 2026-12-25 with TypeScript 7.1.2, against the source of the package. A unit file class, a handle that extends `Unit` with a state and a `this` type of its own, and a place that records its calls were written outside the package. They compiled, with exit code 0. `bind()` for a `Service<Connection>` and a `Unit` with the name `a.twelfth` did not compile.
- A probe on 2026-12-25 of the verbs of `systemctl` in a container, on systemd 263 and 259, with the system manager and a user manager: a scope that runs, one that failed, one that is not there, and `dev-sdb1.device`, which is not there. Both versions gave the same answers. `start --wait` of a scope with a `sleep 6` came back after 6.0 seconds, one run on each version.
- A type check on 2026-12-25 with TypeScript 6.0.3, against the source of the package. The two generic forms of `restart()` did not compile. The plain `Unit`, `start()`, `restart()` and `reloadOrRestart()` of a device, and the three handles as a `Pick<Service, 'setProperties'>` did.
- One monotonic timer of a virtual machine with systemd 261.3, read once on each side: `systemctl list-timers` over `--host=` gave a time 3.3 days away from the one that it gave inside the machine.

Sources:

- systemd: the refusal of `bind` is in `src/core/dbus-service.c` ([v263, line 195](https://github.com/systemd/systemd/blob/v263/src/core/dbus-service.c#L195), [v259, line 170](https://github.com/systemd/systemd/blob/v259/src/core/dbus-service.c#L170)), and the one of `cat` in `src/systemctl/systemctl-edit.c` ([v263, lines 35 to 36](https://github.com/systemd/systemd/blob/v263/src/systemctl/systemctl-edit.c#L35-L36), [v259, lines 35 to 36](https://github.com/systemd/systemd/blob/v259/src/systemctl/systemctl-edit.c#L35-L36)). `calc_next_elapse()` in `src/systemctl/systemctl-list-units.c` makes the one time of a timer ([v263, line 700](https://github.com/systemd/systemd/blob/v263/src/systemctl/systemctl-list-units.c#L700), [v259, line 700](https://github.com/systemd/systemd/blob/v259/src/systemctl/systemctl-list-units.c#L700)). For a caller without privileges, `bus_verify_polkit_async_full()` in `src/shared/bus-polkit.c` asks polkit, and a yes allows the call ([v263, lines 615 to 731](https://github.com/systemd/systemd/blob/v263/src/shared/bus-polkit.c#L615-L731), [v259, lines 542 to 641](https://github.com/systemd/systemd/blob/v259/src/shared/bus-polkit.c#L542-L641)).
- go-systemd v22.7.0: `NewConnection()` takes the function that opens the connection ([`dbus/dbus.go`, line 190](https://github.com/coreos/go-systemd/blob/v22.7.0/dbus/dbus.go#L190)), so there too the connection is an input. Its one class `Conn` has the calls for all units, and takes the name and the unit type as strings ([`dbus/methods.go`, lines 115, 359 and 723](https://github.com/coreos/go-systemd/blob/v22.7.0/dbus/methods.go#L359)).

The whole test target ran on 2026-12-26 on the source of zukhruf 2a5df6b5f, on one Linux machine with 32 cores that other work loaded: 2,280 tests in 46 files, and all passed. The run on all cores took 6 min 46 s (load average 11 at its start and 84 at its end). A second run, with the test processes pinned to four cores (`taskset -c 0-3`), took 16 min 53 s (load average 84 at its start and 32 at its end). The containers of the tests were not pinned and used all cores, so this is not the time of a machine with four cores.
