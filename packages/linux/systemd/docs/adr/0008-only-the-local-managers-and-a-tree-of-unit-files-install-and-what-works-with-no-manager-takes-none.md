# Only the local managers and a tree of unit files install, and what works with no manager takes none

Tests changed on 2026-12-29 (#11961): of the tests that this document names, these stay: "--host= reaches the manager of the other machine with each program", "--machine=<user>@.host reaches the manager as that user with each program", "--capsule= reaches the manager of the capsule with each program that takes it, and only for root" in `src/connection.test.ts`; "a machine that systemd did not boot: each verb on unit files over a transport rejects with ClientSideInstallError and changes no file, and with no transport it works on the files of this machine", "a service with an init script on this machine, over a transport: the verbs on it ask the other manager and leave the links in /etc/rc*.d, and with no transport systemd 259 changes these" in `src/systemctl.test.ts`; "install() writes a service and its timer, starts and enables the timer only, and a second install changes nothing" in `src/local-manager.test.ts`; and "install() writes and enables, the same call changes nothing, and a new [Install] section leaves no link of the old one" in `src/unit-file-tree.test.ts`. The others are deleted. No test shows any more what does not compile.

Status: Accepted 2026-12-25 (backlog #10186).

Decision-makers: the session of #10186, on which class installs and on what takes no manager; Ezz, on two splits (2026-12-24). The session asked "the user manager only, or the system manager (root's units) too?", and he picked the option "Both managers". The session asked "is the constructor for a manager on another machine or in a container public?", and he picked the option "Public".

An install needs two things: a folder of unit files that this program can write, and `systemctl` for the same place. `systemctl` also works on other places, and most of them do not have both:

- With `--host=`, `--machine=` or `--capsule=`, it asks a manager of another machine, of a container, of another user or of a capsule. The program can start units there. The folder of that manager can be on another machine or in a container. For `--machine=<user>@.host` and for a capsule, it is on this machine: in the folder of the other user, or in that of the capsule, such as `/var/lib/capsules/<name>/.config/systemd/user`. Root can write there.
- With `--root=`, it works on a tree. The files are on this machine, and no manager runs them.
- With `--image=`, it works on a disk image. The files are in one file, and there is no folder and no manager.

`systemctl` does not always keep these places apart. On a machine that systemd did not boot, a verb on unit files, such as `enable`, works on the files of this machine and exits with 0, also with `--host=`. The code that decides this does not look at the transport.

## Decision

The class of a place says what the place can do. Of the managers, only the local managers have `install()`: `UserManager` and `SystemManager`. A tree has it too.

| Class                          | The place                                       | `install()` | `UnitFiles` takes it | `Unit` and `Jobs` take it |
| ------------------------------ | ----------------------------------------------- | ----------- | -------------------- | ------------------------- |
| `UserManager`, `SystemManager` | A local manager, with its folder                | Yes         | Yes                  | Yes                       |
| `Manager`                      | Each manager that a `Connection` can select     | No          | Yes                  | Yes                       |
| `UnitFileTree`                 | A tree: a folder on this machine and no manager | Yes         | Yes                  | No                        |
| `DiskImage`                    | A disk image                                    | No          | Yes                  | No                        |

- **`Manager` knows no file.** `UserManager` and `SystemManager` extend it with the folder and the calls that write there. They take no connection: each one always has `['--user']` or `['--system']`. So the manager of another user and that of a capsule are each a plain `Manager`. Their folders are on this machine, but the package has no install for them.
- **Both managers are there.** `UserManager` takes only files with the manager kind `'any'`. `SystemManager` also takes those with `'system'`.
- **`new Manager(connection, options)` is public.** It is the way to a manager over a transport.
- **`UnitFiles` takes a `Systemctl`, not a `Manager`.** `Systemctl` is an interface with one method, `systemctl()`. The symlinks between unit files need no manager, so a tree and a disk image also fit.
- **A command for a unit takes a `Manager`.** A start is a job, and only a manager has jobs. So `new Unit(tree, name)` does not compile.
- **A verb on unit files never changes this machine in place of another one.** Over a transport, `Manager` first looks for `/run/systemd/system/`, as `sd_booted()` of systemd does. When the folder is not there, the call rejects with `ClientSideInstallError`, and `systemctl` does not run. When it is there, `systemctl` gets `SYSTEMD_IN_CHROOT=0`, so it asks the other manager also from a chroot.

## Considered Options

- **`install()` on each `Manager`.** For a manager on another machine, it would write the file on this machine, where that manager does not look.
- **The folder as an input of a manager.** A running manager reads only the folders of its own `UnitPath`. A caller could name a folder that no manager reads. [ADR 0009](./0009-the-folder-of-a-users-unit-files-comes-from-the-running-manager.md) says where the folder comes from.
- **`Unit.enable()` and `Unit.disable()`.** They change files, and not a unit. They also work on a tree, on a disk image and for a template, which is no unit. So they are calls of `UnitFiles`.
- **Only the user manager.** Ezz picked both managers.
- **An internal constructor of `Manager`.** Ezz picked the public one.
- **Run the verb on unit files, and look at the result.** `systemctl` exits with 0 after it changed the wrong machine. So the package looks before the call.
- **One interface over launchd and systemd in this package.** This is a package of its own, for later (#10187). [Root ADR 0019](../../../../../docs/adr/0019-linux-packages-share-one-folder-and-keep-their-names.md) records the choice to build systemd first.
- **One class for each kind of place, and `install()` only on the local managers and on a tree.** This option was selected.

## Consequences

- To install on another machine or in a container, run the program there. To install for another user, run the program as that user.
- For a capsule, the caller does the steps of an install. As root, it writes the unit file into the folder of the capsule, and calls `reload()` of the `Manager`, `UnitFiles.enable()` and `Unit.start()`. The test of `--capsule=` does this.
- `UnitFiles` still works over a transport. It can enable a unit whose file is already there, and it writes no unit file.
- To put unit files into a disk image, mount it and use a `UnitFileTree`.
- A program in a container that systemd did not boot cannot change or read unit files over a transport. It gets `ClientSideInstallError`, which has the `verb` and the `connection`. Verbs that ask a manager, such as `start`, have no such check.
- With `['--user']` or `['--system']`, a verb on unit files works on the files of this machine, also where systemd did not boot it. The caller asked for that.
- `Manager.systemctl()` takes each verb, so the types do not stop a verb that the place refuses. `systemctl` refuses it.
- `['--system', '--machine=<name>']` for a booted container compiles, and it is not proved. The tests reach `runner@.host`, another user of the same machine. With the name of a container, they prove only the refusal for one that is not there.

## Confirmation

The tests in a container run on systemd 263 and 259.

- `src/connection.test.ts`, against managers that answer:
  - "--host= reaches the manager of the other machine with each program": over a real ssh to the same machine.
  - "--machine=<user>@.host reaches the manager as that user with each program".
  - "--capsule= reaches the manager of the capsule with each program that takes it, and only for root": `UnitFiles` enables a unit there, and `Unit` starts it.
  - "a verb on unit files over --host= in a chroot changes the files of the other machine, and where systemd did not boot this one it rejects and changes none".
- `src/systemctl.test.ts`:
  - "a machine that systemd did not boot: each verb on unit files over a transport rejects with ClientSideInstallError and changes no file, and with no transport it works on the files of this machine": 15 verbs over 4 connections. When systemd is there again, the same calls reject with `ManagerUnavailableError`.
  - "a chroot of a machine that systemd booted, over a transport that nobody answers: each verb on unit files rejects with ManagerUnavailableError, and changes no file of the chroot".
  - "the user manager of another host does not compile, because systemctl refuses it".
- `src/local-manager.test.ts`, "install() writes a service and its timer, starts and enables the timer only, and a second install changes nothing": as root with the system manager, and as a user with the user manager.
- `src/user-manager.test.ts`, "what a user manager cannot install does not compile", and `src/system-manager.test.ts`, "a system manager takes a file and a drop-in for each manager, and those for a system manager".
- `src/unit-file-tree.test.ts`, "what a tree cannot do does not compile": a tree is no `Manager`. "install() writes and enables, the same call changes nothing, and a new [Install] section leaves no link of the old one" installs into a tree with `--root=`.
- `src/disk-image.test.ts`, "an image is no manager and no folder, and a relative path does not compile".
- `src/manager-state.test.ts`, "a call that systemctl would refuse or misread does not compile": a `Manager` has no `install`.
- Mutants of the check before a verb on unit files: 10 of 10 were caught. Two of them are a `Manager` that ignores the transport when it decides whether a connection has one, and a `Manager` that gives such a verb no check and no variables. The others change the check for a booted machine (always yes, always no), take `--capsule=` for a connection with no transport, leave `revert` out of the verbs, leave all the verbs out, set `SYSTEMD_IN_CHROOT=0` also for a connection with no transport, and leave `SYSTEMCTL_SKIP_SYSV` out or set it for each connection. The test for the last two is "a service with an init script on this machine, over a transport: the verbs on it ask the other manager and leave the links in /etc/rc*.d, and with no transport systemd 259 changes these" in `src/systemctl.test.ts`. It ran once on each version. It caught them on 259 and not on 263, because only 259 changes the links of an init script on this machine.
- The source of systemd: `install_client_side()` in `src/systemctl/systemctl-util.c` looks at the variable `SYSTEMCTL_INSTALL_CLIENT_SIDE`, at the root, at the variable `SYSTEMD_OFFLINE`, at a chroot, at `sd_booted()` and at `--global`. On v263 it also looks at `--vendor`. On both versions, it looks at no transport ([v263, lines 971 to 997](https://github.com/systemd/systemd/blob/v263/src/systemctl/systemctl-util.c#L971-L997), [v259, lines 891 to 912](https://github.com/systemd/systemd/blob/v259/src/systemctl/systemctl-util.c#L891-L912)). It reads `SYSTEMD_OFFLINE` and looks for a chroot through `running_in_chroot_or_offline()` in `src/shared/verbs.c` ([v263, lines 25 to 51](https://github.com/systemd/systemd/blob/v263/src/shared/verbs.c#L25-L51), [v259, lines 14 to 40](https://github.com/systemd/systemd/blob/v259/src/shared/verbs.c#L14-L40)).

The whole test target ran on 2026-12-26 on the source of zukhruf 2a5df6b5f, on one Linux machine with 32 cores that other work loaded: 2,280 tests in 46 files, and all passed. The run on all cores took 6 min 46 s (load average 11 at its start and 84 at its end). A second run, with the test processes pinned to four cores (`taskset -c 0-3`), took 16 min 53 s (load average 84 at its start and 32 at its end). The containers of the tests were not pinned and used all cores, so this is not the time of a machine with four cores.
