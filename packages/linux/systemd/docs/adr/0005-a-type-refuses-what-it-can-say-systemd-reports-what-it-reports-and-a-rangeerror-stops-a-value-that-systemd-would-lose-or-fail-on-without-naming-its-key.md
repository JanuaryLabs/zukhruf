# A type refuses what it can say, systemd reports what it reports, and a `RangeError` stops a value that systemd would lose or fail on without naming its key

Tests changed on 2026-12-29 (#11961): of the tests that this document names, these stay: "the verbs of a scope reach its processes, and state() says how it is" in `src/scope.test.ts`; "MemoryMax=2.3G is written, because systemd takes it", "… is a RangeError that names … and not the value", "Bogus, which is no section, is a RangeError that names it and not its value" in `src/render.test.ts`; "install() rejects for a file that the manager refuses, with and without an [Install] section, before it starts or enables a unit" in `src/local-manager.test.ts`; "…, which a reload of the manager would change, is a RangeError with the key and without the value" in `src/assignment.test.ts`; and "… in a value of a wider type is a RangeError that names the key and not the value" in `src/systemd-run.test.ts`. The others are deleted. No test shows any more what a type refuses, or that systemd changes a value which the renderer refuses.

Status: Accepted 2026-12-25 (backlog #10186).

Decision-makers: the session of #10186, from probes and tests on systemd 263 and 259, and from the source of systemd.

A caller can give a key a value that systemd does not take. The types of the package have 504 key names ([ADR 0003](./0003-the-tables-of-systemd-write-the-keys-and-a-person-writes-one-row-for-each-kind-of-value.md)), and many of them have such values. systemd does one of two things with them:

- **It reports the value.** For `UMask=00-1` it says "Failed to parse UMask=00-1, ignoring: Invalid argument" and loads the unit without the key. For some values it refuses the unit.
- **It says nothing.** `StateDirectoryQuota=1.5` is 1 byte. `RestartSec=0.0000009s` is 0. `AllowedCPUs=010-011` is the CPUs 8 and 9, because systemd reads a leading 0 as octal. The unit loads, and does something else than the caller wrote. `CONTEXT.md` calls this a loss.

Each review of the unit file classes in #10186 found more such values. So the package needs one rule for what it checks, and not one answer for each value.

## Decision

Three cases decide what the package checks of the value of a key.

**A. A type refuses what a type can say exactly and cheaply.** The wrong value does not compile.

**B. What systemd reports when it loads the unit is written, and not checked.** `SystemdAnalyze.verify()` gives the words of systemd. An install rejects with `UnitRefusedError` for a unit that systemd refuses.

**C. A `RangeError` is for a loss, and for a value that fails only the start, with an error that names no key.** A loss is a value that systemd drops, changes or reads as another key, with no message at its default log level. It is enough that 263 or 259 does so. The consequences have an exception, `SecureBits`. The message of a check in `src/render.ts` or `src/assignment.ts` names the key. It does not quote the text of the caller, which can be a secret. It can have a word of a fixed list, such as `udplite` or `noauto`.

`src/render.ts` holds the checks of case C that a unit file, a drop-in and an assignment share. `src/assignment.ts` adds the values that only an assignment loses, such as those that a reload of the manager changes. `src/drop-in-file.ts` adds what `systemctl enable` does not read in a drop-in: a `DefaultInstance` for a unit that is no template, and an `[Install]` for a unit type or a name prefix. `specified` refuses a `%` at the end of a word itself, because the `%` would make a specifier with the value after it. It does not know its key, so its message names none.

The rule is about values. Some checks are wider than case C, and they are a `RangeError` too. They have a section of their own below.

### Case A, worked out

- **The partition of an image.** `options` of an image is a record by partition, `{ root: 'ro' }`. The text `'root:ro'` does not compile, because a text can name any partition. systemd reports a name that it does not know: "Invalid partition name foo, ignoring". It says nothing about `swap` and `root-verity`, which it knows, but for which it has no mount point. The type `Partition` has the eight names with a mount point.
- **An octal number in a small set.** `'RTMIN+010'` is the signal RTMIN+8 for systemd. The type `RealtimeSignal` has each of its 62 words, and `NiceLimit` has `+0` to `+19`, so `'RTMIN+010'` and `'+010'` do not compile.
- **A key of `setProperties()`.** `systemctl set-property` does not take the same keys for each unit type. For a limit of a swap it says "Unknown assignment: MemoryMax=64M". An earlier form of the types offered a swap 40 keys that systemctl refuses, and offered a slice and a scope `RestrictNetworkInterfaces`. Now the argument of the handle of each unit type has only keys that systemctl of 263 takes for its unit type:

  | Unit type                                    | `Description`, `Markers` | Limits | `RestrictNetworkInterfaces` | `OOMRules` and the `ManagedOOM…` keys but `ManagedOOMPreference` |
  | -------------------------------------------- | ------------------------ | ------ | --------------------------- | ---------------------------------------------------------------- |
  | Service                                      | yes                      | yes    | yes                         | yes                                                              |
  | Socket, mount                                | yes                      | yes    | yes                         | no                                                               |
  | Slice, scope                                 | yes                      | yes    | no                          | yes                                                              |
  | Swap, automount, target, path, timer, device | yes                      | no     | no                          | no                                                               |

- **A verb.** `restart()` and `reloadOrRestart()` of a `Unit` do not compile for a name whose type is a scope. systemd refuses both for each scope that is there: "Job type restart is not applicable for unit a.scope." `start()` compiles, because systemd does not refuse it each time. For a scope that runs, it exits with 0 and changes nothing, and with `wait` the call resolves when the scope ends.

A type can also refuse what systemd takes, when the call would not do what it says. `setProperties()` has such cases, and these are examples:

| What does not compile                                    | Why                                                                                                                                                        |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DefaultMemoryLow` and `DefaultMemoryMin`                | 259 takes them. 263 exits with 0, says that the property "is deprecated, ignoring assignment", and sets nothing                                            |
| `IPAccounting` and `NFTSet` for a unit of a user manager | systemctl takes them, and a user manager does not obey them                                                                                                |
| A reset of `Markers`                                     | `Markers=` exits with 0 and clears nothing                                                                                                                 |
| Two markers with no sign                                 | Of `needs-restart needs-reload`, systemd keeps the last one. systemctl exits with 0                                                                        |
| Two sets in an `NFTSet`                                  | systemd writes only the last one into its drop-in                                                                                                          |
| A text of `specified`                                    | systemd expands no specifier in an assignment                                                                                                              |
| A percentage for a `Memory…` key and for `TasksMax`      | systemd keeps it in a file of its own, which it reads after the file of a number. After `MemoryMax=50%` and then `MemoryMax=64M`, a reload gives 50% again |

### Case C, worked out

- **A number that systemd changes.** The three values of the context are a `RangeError`. So is 0 for `TimeoutStopSec` of a service, which systemd reads as `infinity` in a unit file.
- **A text that becomes another key.** A newline in `SyslogIdentifier` ends the line, and systemd reads `User=root` after it as a key.
- **Two keys, of which one has no effect.** With a `RestartSec` that is equal to `RestartMaxDelaySec`, systemd ignores `RestartSteps`. It reports a `RestartSec` that is longer, so that one is case B.
- **A start that names no key.** With a space in the path of a `LoadCredential`, the unit loads, and the service ends with code 1 and no message about the key.

### Checks that are wider than case C

- **A key that the section does not have.** TypeScript takes an object with more keys than the parameter has, when the object comes from a variable. So `const limits: LiveProperties = { MemoryMax: '64M' }` can go to the `setProperties()` of a timer. The call does not drop the limit. It rejects with the `RangeError` "[Unit] has no key MemoryMax" before it runs systemctl. This is no loss: systemctl would report the key and name it. The type refuses the literal, and the check finds what the type cannot see. The renderer also has no kind for such a key, so it does not know how to write the value. The message has the key as the caller wrote it: `Timers`, and not `OnCalendar`, the directive that the renderer writes for a reset of that family. An empty `Listen` list is refused there too, though it would write no line.
- **A name that is no section.** The types have only the sections of systemd. When untyped code or a variable of a wider type brings another name along, the renderer refuses it: "systemd has no section [Bogus]". Each class takes its own members, such as `name`, `manager` and `device`, out before it calls the renderer, so every other name is a mistake of the caller. A name that begins with `X-` is refused too, though systemd ignores such a section by design (systemd.unit(5)). `[Target]` and `[Device]` are refused, because these unit types have no section of their own. A section that systemd has, but that the unit type does not, is written, and systemd reports it: case B.
- **A value that systemd reports, of a kind that it loses for another key, another number or another name.** A number of bytes with a fraction is a `RangeError` for each key of its kind, because systemd cuts `4096.9` to 4096 with no message. It reports `MemoryMax=0.5`. The check does not tell the two apart, because a number is a count of bytes, and one with a fraction is a mistake. In an assignment, a space in the path of a device has no spelling, because systemd ends the path at the first space. For an `IOReadBandwidthMax` of 100 and the device `/dev/a 1M`, it sets a limit of 1000100 bytes for `/dev/a`, and says nothing. For an `IODeviceWeight` it reports such a text and names the key. A probe on 263 and 259 saw both. The check is one for all these keys. The name of a variable in a command has one check too, `commandVariable()` in `src/render.ts`, which has the form of a right name. A name such as `A}B` is case C, because `${A}B}` is the variable `A` and then a text. For the other wrong names that probes ran on 263 and on 259 (`${1A}`, `$1A`, `${}`, `$`, `${A=B}`, `${A B}`, `${É}`, `$A-B` and `${A-B}`), the service starts, and the journal says "Invalid environment variable name evaluates to an empty string: " and the name. The program got an empty argument for `${1A}`, `${}`, `${A B}` and `${A-B}`, and no argument for `$A-B`. For the other four, no probe recorded the arguments.
- **A value that systemd takes, and that breaks a later read.** systemd gives a word of a command with a noncharacter, such as U+FFFE, to the program. Then `systemctl show` gives no property of the unit: "Failed to get properties: Invalid argument". A probe saw this on 263 and 259. `state()` would have nothing to read. In the path of the program, 263 reports the noncharacter and refuses the unit, and 259 runs the program. The comment of `commandWord()` in `src/render.ts` and the test "command … with a noncharacter, which systemctl then cannot show is a `RangeError` …" in `src/render.test.ts` have the case.
- **A text that Node.js changes before systemd sees it.** UTF-8 has no form for half of a surrogate pair, and Node.js writes U+FFFD in its place. So systemd would get another text than the caller wrote, and could not know it. For a word of the program of a transient unit, `checkArgument()` in `src/names.ts` refuses it, and also a NUL, which no argument of a program can hold.
- **A value whose effect in systemd is not proved.** The README says of an escaped NUL in a text: "What it does with an escaped one is not proved". A NUL with no escape is case C, because it ends the line.
- **A value of a shape that the type refuses, and that cannot be written.** Untyped code can give a text where a list belongs, such as `After: 'a.service'`, or a `data` of `StandardInput` that is no list. The renderer writes each member of a list, and here it has none. So it writes no line that systemd could report.
- **Names and files.** A wrong name of a unit, a unit file or a drop-in is no value of a key. A mount, an automount, a swap and a device get their name from a path, such as the `Where` of `[Automount]`. A path with a `..` after a folder, one that is too long for Linux, or one with a NUL or half of a surrogate pair gives no name, so there is no file that systemd could load. systemd does not read a drop-in whose name does not end in `.conf`, and it reads an empty unit file as a mask. `verify()` refuses a file that systemd does not read in that call, because no words of systemd would be about it. A tree refuses a symlink that leads out of it, because systemctl can follow one and change files of the machine that runs.

### In the tests

A row that must not compile keeps its `@ts-expect-error`. At run time a test of such a row asserts only what this ADR promises: the `RangeError` of case C or of a wider check, or what systemd says or does with the unit. For example, `src/drop-in-file.test.ts` expects the `RangeError` for a key that the section does not have, and `src/path-file.test.ts` expects the one for a wrong name, and looks at the folders that systemd made. A test never asserts an accident, such as a `TypeError` from a read of `undefined`, or the state of an object that the type refuses to build. Where the ADR promises nothing at run time, the test does not call the row.

## Considered Options

- **Check everything that systemd ignores.** This is a second parser of systemd in TypeScript. It has to follow each release, and it is wrong where it differs. The package had such checks for modes, numbers, names of users, paths of programs and more. They were removed, because systemd reports these values itself. `@ac-kit/format-systemd` 0.1.2 has checks of this sort: it refuses a quote in the path of a program and a wrong name of a variable, and systemd reports both.
- **Check nothing.** `systemd-ts` 263.0.0 writes a plain value as `String(value)`. Then a loss stays silent: no message of systemd tells the caller that `010` is 8.
- **Refuse by a check at run time what a type can refuse.** The caller then learns it when the program runs. For a limit of a swap, systemctl gives that answer already.
- **A type for each rule, whatever it costs.** `PrivateNetwork: true` with a `NetworkNamespacePath` is a loss that a type can say, and so is `PrivateIPC: true` with an `IPCNamespacePath`. Each pair doubles the union of the process keys. tsc made 216,334 types for the package without the two pairs, and 517,646 with them, and its memory went from 217 MB to 581 MB. That is not cheap, so the two pairs are a `RangeError`.
- **Only keys that both versions take.** `CPUSetPartition`, `BindNetworkInterface` and `OOMRules` compile, though systemctl of 259 refuses them. It says so, and a program does not know at compile time which systemd it meets.

## Consequences

- A `ServiceFile` that the package made is not always a file that systemd takes in full. A caller who wants to know asks `SystemdAnalyze.verify()`. An install rejects only when systemd refuses the unit, and not when it ignores a key.
- A value that systemd starts to report in each supported version needs no check any more, and a new loss needs one. Each check of case C says in the code what systemd does with the value.
- **The list of losses has what the probes found.** Nothing proves that it is complete.
- **Code that is generic over the name of a `Unit` cannot call `restart()` or `reloadOrRestart()`.** `<N extends UnitName>(unit: Unit<N>) => unit.restart()` does not compile, and the long error does not name the cause. Such code takes a plain `Unit`. A name of the type `UnitName` compiles, also when it is the name of a scope at run time, and then the answer comes from systemd.
- A restart of a `Unit` that is a device compiles. systemd refused it for a device that is not there. For a device that is there, nobody probed it.
- A new key in the argument of a `setProperties()` needs a row in the tables of `src/unit.test.ts`, or the test does not compile. A new handle does not get a table by itself.
- Some checks refuse a little more than the loss. A number of bytes below 1 is a `RangeError` for each key of its kind, though systemd reports `MemoryMax=0.5`.
- **Six words of `SecureBits` compile in a unit file, though 259 loses them.** They are `no-cap-ambient-raise`, `exec-restrict-file`, `exec-deny-interactive` and the `-locked` word of each. 259 ignores them and says nothing. 263 reads them, and they have no other spelling. A `RangeError` would take them away from 263, with nothing to write in their place. So the comment of the key and the README say it.
- **A key of a transient unit whose every value the package refuses does not compile.** 259 writes `ExtensionImages` and `MountImages` with no path into the file that it keeps for the unit, and `RootImageOptions` with no options, so a reload of the manager loses each value. In probes on 263 some values of each key came back, and others did not: an `ExtensionImages` of `/a b` became `/a`, and a `MountImages` with the source `/x y.raw` and a `RootImageOptions` with a quote were gone. The package takes the keys away from 263 all the same. What differs from `SecureBits` is that the caller has another way: a `ServiceFile` takes the three keys. `UnreadKey` in `src/systemd-run.ts` keeps them out of the types. When a wider type hides one of the seven keys of `UNREAD_KEYS`, which has these three, or a `NUMAPolicy` that a reload would lose, the call is a `RangeError` before `systemd-run` is called: `src/systemd-run.test.ts`, "… in a value of a wider type is a RangeError that names the key and not the value" and "a NUMAPolicy of `preferred` with no NUMAMask, in a value of a wider type, is a RangeError".
- A check of two keys sees one file. When a drop-in changes one key of such a pair, and the unit file has the other, the package does not see the loss.

## Confirmation

**Tests of case A.**

- [`src/unit.test.ts`](../../src/unit.test.ts), "systemctl takes each key that the type of … has, on systemd …": the handle of each of the 11 unit types, on 263 and 259. The table of each handle is complete by the compiler: a key with no row does not compile. The test asks systemctl for each row, and then looks for the drop-in of each key that was taken, because an exit code of 0 does not prove it. `Markers` is in no file.
- `src/unit.test.ts`, "a property that systemd refuses for each value, loses or does not reset does not compile": its 24 rows have the percentage, the reset of `Markers`, two markers with no sign, `IPAccounting` in a user manager, two sets in an `NFTSet`, and a text of `specified`.
- `src/swap.test.ts`, "a swap has no verb that systemd refuses for each one, and a property that it refuses does not compile", with the like tests in `src/slice.test.ts` and `src/scope.test.ts`. `src/timer.test.ts`, "a limit of a timer does not compile", with the same for a path, a target, an automount and a device.
- `src/scope.test.ts`, "a restart of a Unit whose name is a scope does not compile, and one of a name that can be another unit does". "the verbs of a scope reach its processes, and state() says how it is, on systemd …" shows that systemd refuses both verbs, on both versions.
- `src/values.test.ts`, "the mount options of an image without a partition that systemd mounts do not compile", and `src/service-file.test.ts`, "a number with a leading 0, which systemd reads as octal, does not compile for a signal and a nice level".

**Tests of case B.** [`src/render.test.ts`](../../src/render.test.ts), "… is written, because systemd takes or reports it". `src/service-file.test.ts`, "systemd … loads each service that compiles, and refuses, changes or ignores what does not", compares the words of systemd on both versions. It has silent rows too, for which systemd says nothing. `src/local-manager.test.ts`, "install() rejects for a file that the manager refuses, with and without an [Install] section, before it starts or enables a unit", expects the `UnitRefusedError`.

**Tests of case C.**

- `src/render.test.ts`, "systemd … changes each value that the renderer refuses for it, without a word": for the numbers and addresses that systemd changes, a real systemd loads each text, prints no message and gives the other value. It runs on 263 and 259. "systemd 259 reads a leading 0 of a percentage as octal, without a word" has the percentages that show no fixed number.
- `src/render.test.ts`, "… is a RangeError that names … and not the value", and `src/assignment.test.ts`, "…, which a reload of the manager would change, is a RangeError with the key and without the value".

**Tests of a check that is wider than case C.** `src/unit.test.ts`, "setProperties() of a handle with no limits refuses a limit that its argument hides, before it calls systemctl". A timer and a swap are two of its handles. `src/render.test.ts`, "… in a section that does not have it is a RangeError that names …", for each family of keys. For a name that is no section: `src/render.test.ts`, "…, which is no section, is a RangeError of … that names it and not its value", with `Bogus`, `X-Bogus`, `Target` and `name` in a unit file and in a drop-in, and "a name that is no section does not compile, and is a RangeError that names it" in `src/service-file.test.ts` and in `src/drop-in-file.test.ts`.

**Mutants.**

- The writers, of which these checks are a part: 291 rows ran, 273 were caught, 14 survived and 4 were not valid. Caught in this area: no check of a `RestartSec` of 0, no check of the `x-systemd.` options of a swap, no check of the name of an interface in an assignment, `options` of an image as a text or as a record of any name, and only the first partition of an image written.
- The types of `setProperties()` and of the two verbs, in two rounds. In the first, 25 of 27 were caught. The other two removed a row or its reset from a table of the test, and the table then did not compile, which is its purpose. In the second, all 31 were caught. Among them: a swap with the old type, `RestrictNetworkInterfaces` for a slice, one key more for each handle, and a `restart()` that refuses nothing.
- The behavior of `setProperties()` and of the two verbs on 263 and 259: 26 of 26 were caught, 10 and 16. Among them: a call that runs nothing, and a hidden limit that is dropped.

**Probes**, on 263 (263-1) and 259 (259.9-0ubuntu0.1):

- 730 unit files with one case each, one run for each version: the words of `systemd-analyze verify`, the loaded value and the journal. They sorted the checks into case B and case C.
- 40 values of removed checks, written by the package. 263 printed a line for each. 259 printed one for all but a control character in `Description`, which it keeps whole.
- 47 keys of `set-property` for each of the 11 unit types, with a unit of the system manager and one of a user manager. systemctl took the same keys for both. The refusals are those of systemctl: over D-Bus, the manager took `MemoryMax` for a swap and `RestrictNetworkInterfaces` for a slice.

**The source of systemd** (read, not run):

- [`src/shared/bus-unit-util.c`](https://github.com/systemd/systemd/blob/v263/src/shared/bus-unit-util.c#L3017-L3093) of v263, lines 3017 to 3093: the tables of keys that systemctl has for each unit type. A swap, a target and a device have only the general one. `RestrictNetworkInterfaces` is in `execute_properties` (line 2746), which a slice and a scope do not have. Line 3128 is "Unknown assignment". v259 has the same in lines 2787 to 2863, 2525 and 2898.
- `src/shared/bus-unit-util.c` of v263, lines 76 to 77, 2606 and 2607: `DefaultMemoryMin` and `DefaultMemoryLow` are deprecated and ignored. v259 reads them (lines 2351 and 2352).
- [`src/shared/gpt.c`](https://github.com/systemd/systemd/blob/v263/src/shared/gpt.c#L156-L194) of v263, lines 156 to 194: 13 names of partitions, of which eight have a mount point. v259 has the same in lines 98 to 125.
- `src/core/transaction.c`, v263 line 1094 and v259 line 1001: "Job type %s is not applicable for unit %s."

**Other tools, read on 2026-12-25:** [`@ac-kit/format-systemd` 0.1.2](https://cdn.jsdelivr.net/npm/@ac-kit/format-systemd@0.1.2/dist/format-systemd.js), lines 117 to 119 (the path of a program) and 182 to 190 (the name of a variable). [`systemd-ts` 263.0.0](https://cdn.jsdelivr.net/npm/systemd-ts@263.0.0/src/main/internal.ts), `stringifyUnitValue`, lines 349 to 365.

The whole test target ran on 2026-12-26 on the source of zukhruf 2a5df6b5f, on one Linux machine with 32 cores that other work loaded: 2,280 tests in 46 files, and all passed. The run on all cores took 6 min 46 s (load average 11 at its start and 84 at its end). A second run, with the test processes pinned to four cores (`taskset -c 0-3`), took 16 min 53 s (load average 84 at its start and 32 at its end). The containers of the tests were not pinned and used all cores, so this is not the time of a machine with four cores.
