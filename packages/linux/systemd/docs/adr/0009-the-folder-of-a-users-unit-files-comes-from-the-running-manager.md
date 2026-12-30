# The folder of a user's unit files comes from the running manager

Tests changed on 2026-12-29 (#11961): of the tests that this document names, these stay: "folder() follows the running manager, also with signs of the shell in its path", "folder() of a manager with a SYSTEMD_UNIT_PATH of its own rejects when no entry is a folder of a user, and gives /etc/systemd/user when that is the only one" in `src/user-manager.test.ts`; "runtime keeps the file and its links in /run", "install() of a user manager whose XDG_CONFIG_HOME has a ".." and a space writes and loads a unit with no [Install], which systemctl cannot enable there" in `src/local-manager.test.ts`; and "systemctl gets four variables of env where they are set, LC_ALL=C and the switches of its verb, and nothing else", "no XDG_RUNTIME_DIR and no session bus: ManagerUnavailableError with the words of systemctl", "systemctl is not on the PATH: SystemdUnavailableError, whose cause is the ProgramNotFoundError" in `src/systemctl.test.ts`. The others are deleted.

Status: Accepted 2026-12-25 (backlog #10186).

Decision-makers: the session of #10186.

An install writes a unit file into a folder, and then a manager loads it from there. So the package must know the folder that the manager reads.

For a user manager, systemd.unit(5), "Unit File Search Path", gives `$XDG_CONFIG_HOME/systemd/user`, and `~/.config/systemd/user` when the variable is not set. The variable that counts is the one in the environment of the manager. The manager starts through `user@.service`, not from the shell of the user, so its environment can differ from the one of the program that installs. A program that reads its own `XDG_CONFIG_HOME` can then write a file where no manager looks.

For the system manager, the same page gives fixed folders: `/etc/systemd/system`, and `/run/systemd/system` for what a reboot removes.

## Decision

`UserManager.folder()` asks the running manager for its `UnitPath`, and takes the folder from the answer.

- **The folder is the first entry that ends in `/systemd/user`.** systemd puts the folder of the user before `/etc/systemd/user` and the other folders that all users share.
- **With `runtime: true`, it is the first such entry below `/run/`.** systemd puts the one in `$XDG_RUNTIME_DIR` before `/run/systemd/user`.
- **The package undoes the quotes of `systemctl`.** `systemctl` puts an entry with a space or a sign of the shell in double quotes, with a `\` before some signs.
- **The package keeps no answer.** Each call of `folder()` asks again.
- **`SystemManager.folder()` runs no program.** It gives `/etc/systemd/system`, or `/run/systemd/system` with `runtime: true`.

## Considered Options

- **Read `XDG_CONFIG_HOME` in the environment of the program.** This is the environment of another process. The first test below has a manager with the variable and a program without it: this option would give `~/.config/systemd/user`, which that manager does not read.
- **Always use `~/.config/systemd/user`.** This is wrong for the same manager.
- **Read the environment of the manager, and build the path from it.** NixOS does this. The package would then repeat the rule of systemd for the variable and its default. `UnitPath` is the result of that rule.
- **Ask the system manager too.** Its folder does not depend on a variable of a user, and the manual page names it.
- **Take the folder from the `UnitPath` of the user manager.** This option was selected.

## Consequences

- `UserManager.folder()` needs a running manager. When the manager is not there, or the program has no way to it, the call rejects with `ManagerUnavailableError`. When the manager refuses the connection, as the manager of another user does, it rejects with `PermissionDeniedError`. When there is no `systemctl` on the `PATH`, it rejects with `SystemdUnavailableError`.
- Each call of `UserManager.folder()` runs `systemctl show` once when it succeeds. When `systemctl` fails with words on stderr that are no refusal of permission, the package runs a second one, `systemctl show --property=Version`, to learn whether the manager is there.
- The path is the one that the manager gives, also with a `..` in it. `systemctl` enables no unit in a folder whose path has a `..`. So an install of a unit with an `[Install]` section rejects there with a `ProgramFailedError` of `enable`. The enable comes after the start, so the unit then runs from its new file and is not enabled. An install of a unit without the section works.
- A user manager with a `SYSTEMD_UNIT_PATH` of its own can have no entry that ends in `/systemd/user`. Then `folder()` rejects with a plain `Error`. When the only such entry is `/etc/systemd/user`, `folder()` gives that folder, which all users share, with no error.
- `SystemManager.folder()` does not see a `SYSTEMD_UNIT_PATH` of the system manager. It gives the same folder, also when that manager does not read it.

## Confirmation

- `src/user-manager.test.ts`, "folder() follows the running manager, also with signs of the shell in its path", on systemd 263 and 259: a drop-in for `user@1001.service` sets `XDG_CONFIG_HOME` to a folder whose name has a space, a `"`, a `$`, a `\` and a `'`. The environment that the test gives the program does not have the variable. `folder()` gives `systemd/user` in that folder. An `install()` writes the file there, and the manager says that the unit is enabled.
- `src/local-manager.test.ts`, "install() of a user manager whose XDG_CONFIG_HOME has a ".." and a space writes and loads a unit with no [Install], which systemctl cannot enable there", on systemd 263 and 259: `folder()` gives the path with the `..`, and the unit runs the program of the file that was installed. An install of the same unit with an `[Install]` section then rejects with a `ProgramFailedError` of `enable`.
- `src/local-manager.test.ts`, "runtime keeps the file and its links in /run", as root and as a user, on systemd 263 and 259: `folder({ runtime: true })` gives the folder in `/run`.
- `src/system-manager.test.ts`, "folder() is the one of systemd.unit(5), and asks no program": the manager gets an empty environment, and both folders are the ones above.
- `src/systemctl.test.ts`, "systemctl gets four variables of env where they are set, LC_ALL=C and the switches of its verb, and nothing else", on systemd 263 and 259. The four are `PATH`, `XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS` and `SSH_AUTH_SOCK` (`src/program.ts`). The test sets `XDG_CONFIG_HOME` too, and asserts the exact set of names that reach `systemctl`, so this variable does not reach it.
- `src/systemctl.test.ts`, "no XDG_RUNTIME_DIR and no session bus: ManagerUnavailableError with the words of systemctl", on systemd 263 and 259: the test starts a unit. `folder()` runs `systemctl` through the same code. So do the `systemctl` calls of two more tests there, on the same versions: "the user manager of somebody else at XDG_RUNTIME_DIR: PermissionDeniedError of each program", and "systemctl is not on the PATH: SystemdUnavailableError, whose cause is the ProgramNotFoundError".
- `src/user-manager.test.ts`, "folder() rejects when no manager gives it an answer: no way to one, one that refuses the connection, one that is not running, and no systemctl", on systemd 263 and 259: the classes above, from `folder()` itself.
- The source of systemd, `src/libsystemd/sd-path/path-lookup.c`: the user manager takes its folder from `xdg_user_config_dir()` ([v263, lines 366 to 371](https://github.com/systemd/systemd/blob/v263/src/libsystemd/sd-path/path-lookup.c#L366-L371), [v259, lines 251 to 256](https://github.com/systemd/systemd/blob/v259/src/libsystemd/sd-path/path-lookup.c#L251-L256)). The order of the entries is in the same file ([v263, lines 480 to 505](https://github.com/systemd/systemd/blob/v263/src/libsystemd/sd-path/path-lookup.c#L480-L505), [v259, lines 357 to 381](https://github.com/systemd/systemd/blob/v259/src/libsystemd/sd-path/path-lookup.c#L357-L381)).
- NixOS, `switch-to-configuration-ng`: it takes `XDG_CONFIG_HOME`, or else `HOME`, "from the user manager's own environment" ([`main.rs`, lines 1414 to 1439](https://github.com/NixOS/nixpkgs/blob/c1d7bcf74ce06544af15a72c395d4dfb1749e690/pkgs/by-name/sw/switch-to-configuration-ng/src/main.rs#L1414-L1439)).
- `src/user-manager.test.ts`, "folder() of a manager with a SYSTEMD_UNIT_PATH of its own rejects when no entry is a folder of a user, and gives /etc/systemd/user when that is the only one", on systemd 263 and 259.
- Read, not run: that `SystemManager.folder()` does not see a `SYSTEMD_UNIT_PATH` of the system manager. It comes from `folder()` in `src/system-manager.ts`.

The whole test target ran on 2026-12-26 on the source of zukhruf 2a5df6b5f, on one Linux machine with 32 cores that other work loaded: 2,280 tests in 46 files, and all passed. The run on all cores took 6 min 46 s (load average 11 at its start and 84 at its end). A second run, with the test processes pinned to four cores (`taskset -c 0-3`), took 16 min 53 s (load average 84 at its start and 32 at its end). The containers of the tests were not pinned and used all cores, so this is not the time of a machine with four cores.
