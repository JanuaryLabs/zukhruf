# The package covers the whole domain of systemd, with no first version, and gives the reason for each part that stays out

Tests changed on 2026-12-29 (#11961): of the tests that this document names, these stay: "lingering() reads what logind says of the user of the process" in `src/user-manager.test.ts`. The others are deleted. The tests of the generated table are gone: `systemd:test-network` compares the table with the sources of systemd. Most tests run on 263 only.

Amended on 2026-12-26 (#10186) for "The package is not published yet": `package.json` no longer has `"private": true`, so the release workflow publishes the package on npm. The owner chose the time of the first release: "Publish now".

Status: Accepted 2026-12-25 (backlog #10186).

Decision-makers: Ezz, on three splits; the session of #10186, on the list of what stays out.

- **No first version.** The session asked whether `systemd-analyze verify` is a method "in v1". Ezz answered on 2026-12-24: "no versions. we need this complete from now. design and probe". The session read this answer as the rule for the whole package. That wider reading is the session's.
- **Lingering.** The session asked: "Lingering (jobs keep running after logout): does the package only report it, or also turn it on?" Ezz picked the option "Report only".
- **npm.** The session asked: "Is @zukhruf/systemd public on npm, as @zukhruf/launchd is?" Ezz picked the option "Public".

systemd is large. It has 11 unit types (systemd.unit(5), "Description"), hundreds of keys, and more than one kind of manager. A package can start with a part of this, such as services and timers, and keep a list for later. A caller who then needs a socket, a mount or a slice meets that list, and must write the unit file by hand or wait for a release.

The name systemd also covers more than units and their managers. The same project has journald for logs, logind for sessions, udev for devices and machined for containers. Each is a program of its own, with its own manual pages. So "the whole of systemd" needs a border, and a document must show where it is.

Why the package exists before a second program needs it is another question. [Root ADR 0001](../../../../../docs/adr/0001-zukhruf-is-a-layered-standard-library.md) answers it, and [root ADR 0019](../../../../../docs/adr/0019-linux-packages-share-one-folder-and-keep-their-names.md) records "systemd now, shared later": build this package now, and an interface over the service managers of more than one system later.

## Decision

The package covers units and their managers completely, as the documents of systemd define them. There is no list for later. A part stays out as another program's domain only when a document names that program. A part that stays out for another reason is under [Consequences](#consequences), with that reason.

**In the package:**

- **Each unit type.** Each of the 11 has a handle. Each of the 10 that can have a unit file has a unit file class. A scope has none, because scope units "are not configured via unit configuration files" (systemd.scope(5)).
- **Each documented key.** A key is in the types when systemd 263 reads it, a manual page documents it, and systemd does not ignore it for that unit type.
- **Each manager that a connection can select:** the system manager, the manager of a user, the manager of another machine or a container, and a capsule. Files that no manager reads yet are covered too, in a tree and in a disk image.
- **What systemd does with units:** the commands for units, unit files, jobs, the environment and the settings of a manager, transient units, and the questions of systemd-analyze(1) about a unit or a value, but for those under [Consequences](#consequences). The API need not have a method with the name of each verb. `systemctl edit` opens an editor, for example, and the package has `installDropIns()`.

**The rule for a new part is: probe it on a real systemd, then make it API.** Where neither a test nor a probe showed a statement, the README says "not proved".

**What another program owns stays out:**

| Part                                                                               | Owner                                  | Document                                         |
| ---------------------------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------ |
| Reading logs                                                                       | journald                               | journalctl(1)                                    |
| Turning lingering on, sessions, inhibitors, a shutdown with a message or a time    | logind                                 | loginctl(1), systemd-inhibit(1), systemctl(1)    |
| The choice of the boot entry                                                       | The boot loader                        | bootctl(1)                                       |
| `sd_notify`, the sockets that a service gets, the watchdog, all inside the process | The program that runs                  | sd_notify(3), sd_listen_fds(3)                   |
| Generators and preset files                                                        | The maker of a distribution, the admin | systemd.generator(7), systemd.preset(5)          |
| `system.conf`                                                                      | The admin of the machine               | systemd-system.conf(5)                           |
| Encrypting a credential                                                            | systemd-creds                          | systemd-creds(1)                                 |
| The tags of devices, the list of disks                                             | udev                                   | udev(7)                                          |
| Containers, and images of whole systems                                            | machined, portabled, nspawn            | machinectl(1), portablectl(1), systemd.nspawn(5) |

Where a unit needs such a part, the package stops at the border. `lingering()` reads what logind says. `catConfig()` reads `system.conf`. `LoadCredentialEncrypted` takes the result of systemd-creds(1). The start of `reboot.target` is the manager's part of a reboot.

**The package is to be public on npm**, as `@zukhruf/launchd` is.

## Considered Options

- **A first version with services and timers, and a list for later.** Ezz refused versions. The keys also do not make a small start cheaper, because a script writes them from the tables of systemd ([`scripts/directives.ts`](../../scripts/directives.ts)).
- **Turn lingering on too, with `loginctl enable-linger`.** It is a setting of logind for a user, and not for a unit: with it, "a user manager is spawned for the user at boot and kept around after logouts" (loginctl(1)). It stays on for each other program of that user.
- **Cover the other programs of the systemd project too,** such as journald and logind. Each has its own interface and its own manual pages, and a caller who only runs units needs none of them.
- **The whole domain of units and managers, with a border that a document shows.** This option was selected.

## Consequences

- On 2026-12-25 the types have 504 key names, and 1,333 pairs of a section and a key. No person writes this list. A newer systemd with other keys makes `npx nx run systemd:test-network` fail, and then the file is written again.
- The package is not published yet: its `package.json` has `"private": true`, beside `"access": "public"` in `publishConfig`. The decision on npm takes effect when that line is removed.
- **An install succeeds with lingering off, and the units stop when the user logs out.** The caller must ask `lingering()`, and tell the user to run `loginctl enable-linger`.
- **The tests cannot prove each part.** They run in a container, which can start no mount, automount or swap and has no loop device. These parts worked once, in a virtual machine: the start of a mount, an automount and a swap, the units that a device starts when it appears, `DiskImage`, `bind()`, `mountImage()`, `SystemdMount` and `switchRoot()`. In the system manager, `WakeSystem` woke the machine from sleep, and the namespace keys, such as `RootDirectory` and `BindPaths`, had their effect. No test repeats that, so a change to one of them needs the probe again.
- That virtual machine had systemd 261.3. The tests run on 263 and 259. So for these parts, the two versions of the tests are not proved.
- Some calls are API with no proof, and the README says so at each one. Examples are `--machine=` with the name of a booted container, `SystemdMount` in the user manager of root, and `readOnly` of `mountImage()` for an image with a GPT.
- Some things stay out for a reason other than an owner. The package does not push changes of a unit, because a push needs a D-Bus client as a dependency ([ADR 0002](./0002-systemctl-is-the-interface-and-busctl-only-moves-running-processes-into-a-scope.md)). It installs nothing on another machine, because the folder of the unit files is not on this one ([ADR 0008](./0008-only-the-local-managers-and-a-tree-of-unit-files-install-and-what-works-with-no-manager-takes-none.md)). It parses no unit file that it did not write: `show()` gives what the manager read, and `cat()` gives the text. It has no method for a verb that only shows a text to a person, such as `systemctl help`.
- **`SystemdAnalyze` covers 14 of the 39 verbs of [systemd-analyze(1) at v263](https://github.com/systemd/systemd/blob/v263/man/systemd-analyze.xml).** The other 25 stay out, for these reasons:
  - `time`, `blame`, `critical-chain` and `dot` show facts that other methods give. `startup()` has the time of each unit, `Manager.show()` the timestamps of the manager, and `related()` the dependencies of a unit.
  - `capability` and `architectures` list words that the types have already, and the directives script reads both verbs. They also give facts of the kernel and of the processor, and not of a unit. No method gives the number of a capability, or decodes a mask of capabilities. `Manager.show()` gives the architecture that the manager runs on, as `Architecture`, but no method says which other one is `secondary`, such as x86 on x86-64.
  - `transient-settings` lists the keys that a command line, such as that of systemd-run(1), can set for a unit type. The directives script reads this verb for the five unit types that systemd-run(1) makes: service, scope, socket, timer and path. The generated types have the list for these five, and for no other, because `SystemdRun` makes no other. The types of `SystemdRun` leave out some keys of the list, such as the seven of `UNREAD_KEYS` in `src/systemd-run.ts`, whose values a reload of the manager loses on 263, on 259 or on both, and `RefuseManualStart`, which only the service of a `trigger()` takes. `SystemdMount` makes a mount or an automount and takes only a few values, and `setProperties()` has types of its own.
  - `io-uring-filter` lists the names that `IOUringFilter` takes. The type of that key takes any text, and `verify()` gives the words of systemd about a wrong name. The verb also lists the system calls whose work each operation can do. No method gives these: they are a fact about the operation, and not about a unit.
  - `restart-delays` calculates the delays from keys of a service, such as `RestartSec` and `RestartSteps`. `show()` gives their properties, such as `RestartUSec` and `RestartSteps`.
  - `dump` and `malloc` print a text that "should not be parsed by applications" (systemd-analyze(1)).
  - `unit-gdb` and `unit-shell` give a person a debugger, or a shell, in a service that runs.
  - `compare-versions` and `image-policy` ask about versions and about policies for disk images. The [UAPI.10 Version Format Specification](https://uapi-group.org/specifications/specs/version_format_specification/) and systemd.image-policy(7) define these, and not the pages of units.
  - `smbios11`, `chid`, `has-tpm2`, `identify-tpm2`, `pcrs`, `nvpcrs`, `srk` and `cpu-features` ask about the firmware, the hardware, the TPM and the processor of the machine, and not about a unit.
  - `inspect-elf` and `dlopen-metadata` read the metadata of ELF files, and not a unit.
- The README section [What the package does not do](../../README.md#what-the-package-does-not-do) tells the reader what stays out.
- A request for a new part has one question first: which document says whose it is? If it belongs to units or their managers, it goes in, or this ADR gets the reason why it stays out.

## Confirmation

- `src/directives.test.ts`, "the generated file has each key that systemd 263 reads and a page documents, but those that it ignores, and no other": it compares the types with `systemd --dump-configuration-items` of a running machine. A second test does the same for the keys of 259.
- `src/directives.test.ts`, "systemd 263 ignores each key that the types leave out of a unit type": systemd says "not supported for this unit type" for each.
- The counts of the keys come from `SECTIONS` in `src/directives.generated.ts`, counted by a script on 2026-12-25. The 11 unit types are `UNIT_TYPES` in `src/names.ts`.
- `src/connection.test.ts` reaches a manager with `--host=` over a real ssh, with `--machine=<user>@.host` and with `--capsule=`, on systemd 263 and 259.
- `src/user-manager.test.ts`, "lingering() reads what logind says of the user of the process", on systemd 263 and 259: `true` for a user who lingers, `false` for one that logind does not list, and `false` after `loginctl disable-linger`.
- The probes in the virtual machine ran on 2026-12-24 in one throwaway machine: Ubuntu 26.10, systemd 261.3, kernel 7.3.0. Ezz allowed it for the parts that a container cannot show: he picked the option "Allow a VM". This was a permission for probes, and not a choice about the design.
- Mutants of 2026-12-25: eight of `lingering()`, three of its answer and five of its errors, all caught on systemd 263 and 259. Seven of the function `documented()` of the directives script, which reads the documented keys from the manual pages: `systemd:test-network` caught five, and the other two give the same output on the pinned pages.
- systemd's manual pages at v263: [loginctl(1)](https://github.com/systemd/systemd/blob/v263/man/loginctl.xml#L186-L195) for lingering, and [systemd.preset(5)](https://github.com/systemd/systemd/blob/v263/man/systemd.preset.xml#L54-L56), which says that it is "not recommended to ship preset files within the respective software packages implementing the units". The other pages of the table were read in systemd 260.5.
- go-systemd, the Go client, draws the same borders between its Go packages: `unit` and `dbus` for units, and `daemon`, `activation`, `journal`, `sdjournal`, `login1` and `machine1` for the rest ([README of v22.7.0, lines 9 to 16](https://github.com/coreos/go-systemd/blob/v22.7.0/README.md?plain=1#L9-L16)).

The whole test target ran on 2026-12-26 on the source of zukhruf 2a5df6b5f, on one Linux machine with 32 cores that other work loaded: 2,280 tests in 46 files, and all passed. The run on all cores took 6 min 46 s (load average 11 at its start and 84 at its end). A second run, with the test processes pinned to four cores (`taskset -c 0-3`), took 16 min 53 s (load average 84 at its start and 32 at its end). The containers of the tests were not pinned and used all cores, so this is not the time of a machine with four cores.
