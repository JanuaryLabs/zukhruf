# The environment is a required input, and the process gets only what the caller names

Changed in part on 2026-12-25 (#11093): the shell of the keeper no longer gets a variable that a shell or the linker reads, and the process gets each of them as the caller gave it. So of the list in the note of #11090 below only its first line still holds. The shell also obeyed such variables. With bash as `/bin/sh`, `TMOUT=1` ended the program after one second, because the `read` of the watcher ended, and with `SHELLOPTS=noexec` nothing ran and the run gave exit code 0. On NixOS with envfs, which finds `/usr/bin/env` on the `PATH` of the process that opens it, an `env` on the caller's `PATH` ran in place of the program. All of this was run on Linux with dash, bash 5.3, zsh and busybox ash as `/bin/sh`, and not on bash 3.2 or macOS, with its BSD `env` and its `DYLD_` variables.

- The shell gets each such variable as the text `NAME=value` in a variable `KEEPER_<n>`. The last exec, `/usr/bin/env`, unsets `KEEPER_<n>` and sets the variable. It also unsets what the caller did not name: `PWD`, `SHLVL`, `OLDPWD` and `_` of the shell, the `LOGNAME` of zsh, and the `NODE_V8_COVERAGE` of Node.js. A caller that wants the coverage of a process names that variable.
- The number `<n>` is one that no `KEEPER_<n>` of the caller has, so the two cannot collide and a caller's own passes as any other variable.
- The names are a list in `src/keeper.ts`. A name is there only when a program reads it: those of the "Shell Variables" of [bash(1)](https://www.gnu.org/software/bash/manual/html_node/Shell-Variables.html) and of [zshparam(1)](https://zsh.sourceforge.io/Doc/Release/Parameters.html) that a shell changed, dropped, printed about or obeyed; `PATH`, for envfs; the variables of [ld.so(8)](https://man7.org/linux/man-pages/man8/ld.so.8.html) and the tunables of [mallopt(3)](https://man7.org/linux/man-pages/man3/mallopt.3.html), which the linker of glibc reads. Each word of the binaries and libraries of the four shells, of `env` and of the linker was tried as a variable, and none is missing. Only `DYLD_` is a prefix, because the linker of macOS takes it as one ([DyldProcessConfig.cpp](https://github.com/apple-oss-distributions/dyld/blob/main/dyld/DyldProcessConfig.cpp)). A name that a later shell reads and the list lacks fails as before.
- For about a millisecond before the program runs, the values of these variables are arguments of `/usr/bin/env`, where `ps` or a log of each exec can see them. No other value of `env` is there, also not that of a name that only looks like one of the list, such as `LD_ACCESS_TOKEN` or `BASH_TOKEN`. So a wide prefix such as `LD_` lost: it shows such a secret.
- A variable whose name is no shell name, such as `INPUT_REPO-TOKEN` of a GitHub action, passes as before: dash drops it, and bash, zsh and busybox ash pass it on. The same is true of an exported function of bash (`BASH_FUNC_f%%`), whose text bash also rewrites. The keeper does not run such a function ([ADR 0004](./0004-a-started-process-ends-with-its-parent-also-when-the-parent-is-killed.md)). Such a name can hold a secret, so whether the package carries it, refuses it or uses a keeper that is no shell is an open decision.
- A name in `env` that is empty or holds `=` rejects the start with a `SpawnRefusedError`, before a process starts. No environment can hold it: the first was lost, and `A=B` with the value `v` arrived as `A` with the value `B=v`. The message gives the name only up to its `=`.
- A program whose path holds `=` starts through `nice -n 0`, and ended with 127 before. `env` takes each operand with a `=` before its utility as a variable, and all operands after the utility as arguments ([POSIX XCU `env`](https://pubs.opengroup.org/onlinepubs/9799919799/utilities/env.html)), so another utility has to come first. `nice` execs its operand and changes nothing else. Without a `nice` on a `PATH`, in a folder whose own path has no `=`, the start rejects with a `SpawnRefusedError`.
- The text of such a variable is about ten bytes longer than the variable, so its longest value on Linux is that much shorter than 128 KiB. At the last exec the text counts twice, in the environment and as an argument. So with arguments that come within a few KiB of the limit of the system (about twice the length of `PATH`), it is that exec that fails: the run then ends with exit code 126 and "Argument list too long" on its stderr, and not with a `SpawnRefusedError`. An IPC channel still adds `NODE_CHANNEL_FD` and `NODE_CHANNEL_SERIALIZATION_MODE`, which a Node.js program removes at its start.

Three other ways lost. All variables as arguments of `env -i` show each secret in the process list, and drop the `NODE_CHANNEL_FD` of an IPC channel. A keeper in Node.js costs 32 ms at each start, against 5 ms in the same run. A native helper needs a binary for each system.

Changed in part on 2026-12-25 (#10741) for Windows, with one exception to "The package adds nothing to it": a start on Windows adds `NoDefaultCurrentDirectoryInExePath=1`, so that neither execa nor `cmd.exe` searches the current folder for the interpreter of a script. When the caller names the variable, in any letter case, its value is kept, also an empty one. libuv also adds variables that Windows programs need, such as `SYSTEMROOT` and `TEMP`, when `env` lacks them. The `PATH` of `env` is read in any letter case there, as Windows does ([ADR 0021](./0021-on-windows-a-run-and-a-start-share-one-start-with-no-keeper-and-a-stop-kills-the-process-tree-at-once.md)).

Changed in part on 2026-12-25 (#11090): the script of the keeper assigns no variable, so it changes none of the caller's. It kept the grace and the path of `sleep` in `grace` and `pause`, and a shell exports a variable that it got from its environment also with its new value (POSIX XCU 2.5.3), so a caller that named one of them got the keeper's value in the program. They are positional parameters now. "The process gets the caller's environment and nothing else" does not hold for these variables, which the shell or Node.js changes before the last exec (probed on Linux with 75 names; bash 3.2 and macOS not run):

- dash drops each variable whose name is not a shell name, such as `npm_config_a-b` or `a.b`. POSIX leaves that open (XCU 2.9.1.6). bash, zsh and busybox ash keep them.
- dash, bash and busybox ash set a given `IFS` and `OPTIND` to their defaults, and dash and busybox ash set a given `PPID` to the parent of the shell.
- bash sets a given `BASH`, `BASHOPTS`, `BASH_VERSION`, `EPOCHSECONDS`, `LINENO`, `OPTERR` and `POSIXLY_CORRECT` to its own value, and drops a given `BASHPID`, `PPID`, `PS1`, `PS2`, `RANDOM` and `SRANDOM`.
- zsh adds `LOGNAME`, sets a given `MACHTYPE`, `OSTYPE`, `TTY` and `ZSH_VERSION` to its own value, and drops a given `signals`.
- Node.js adds `NODE_V8_COVERAGE` when this process has it and the caller does not name it.

Changed in part on 2026-12-25 (#11076) for Windows: the start adds two variables there, not only the one of the note of #10741, each unless the caller names it in any letter case. `NoDefaultCurrentDirectoryInExePath=1` keeps `cmd.exe` from searching the current folder for what a `.cmd` file calls. An empty `PATH` keeps libuv from giving the program the `PATH` of this process, which would decide which programs it finds. The package finds the interpreter of a script itself, on the `PATH` of `env` ([ADR 0021](./0021-on-windows-a-run-and-a-start-share-one-start-with-no-keeper-and-a-stop-kills-the-process-tree-at-once.md)). libuv also gives the program each of these ten variables of this process that `env` does not name ([process.c](https://raw.githubusercontent.com/nodejs/node/v26.15.0/deps/uv/src/win/process.c) lines 50-62 and 645-775), and Node.js has no way to drop them. The package does not empty them, because an empty value is not the same as none: with an empty `USERPROFILE`, `os.homedir()` of Node.js fails. What `cmd.exe` and libuv do is only read, not run on Windows (backlog #6161). The ten:

- `HOMEDRIVE`, `HOMEPATH`, `LOGONSERVER`, `SYSTEMDRIVE`, `SYSTEMROOT`, `TEMP`, `USERDOMAIN`, `USERNAME`, `USERPROFILE` and `WINDIR`.

Status: Accepted 2026-11-27 (backlog #6077).

Changed in part on 2026-11-27 (backlog #6077, unit 3): the keeper also gives `OLDPWD` and `_` from the caller's environment, or unsets them, as it does `PWD` and `SHLVL`. bash as `/bin/sh` drops an `OLDPWD` that is not a folder and loses `_` on the way to the target, so a `NodeCommand` with `env: process.env` lacked both (seen in its test).

Decision-makers: the zukhruf session of backlog #6077 proposes this. It differs from every leader, so Ezz rules on it in the review of the paper.

`node:child_process` gives a child the environment of its parent when the caller gives no `env`. Thus a library that starts a process reads `process.env` without a line that says so. Root ADR 0001 gives each package the tag `layer:island`: the package does not read the environment. [Testing ADR 0009](../../../testing/docs/adr/0009-a-test-never-changes-the-environment-of-its-process.md) says that a test never changes the environment of its process, so a test gives the environment of a child as a value. Of the wrappers of ADR 0001, three build an environment for each child (context-compiler `cli` with its own `HOME`, text2sql `agentBacklog` with a clean environment and its own `HOME`, nx `workspace()` with only `PATH`, `HOME`, `NX_DAEMON` and `NX_NO_CLOUD`).

## The leaders

| Leader | No environment given                                            | Link                                                                                   |
| ------ | --------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Go     | `Cmd.Env` nil: the environment of the parent                    | https://pkg.go.dev/os/exec                                                             |
| Python | `env=None`: the environment of the parent                       | https://docs.python.org/3/library/subprocess.html                                      |
| .NET   | `ProcessStartInfo.Environment` starts as a copy of the parent's | https://learn.microsoft.com/dotnet/api/system.diagnostics.processstartinfo.environment |
| Deno   | the parent's, with `env` added; `clearEnv` removes the parent's | https://docs.deno.com/api/deno/~/Deno.Command                                          |
| execa  | the parent's, with `env` added (`extendEnv: true`)              | https://github.com/sindresorhus/execa                                                  |

Each leader gives the parent's environment by default. Two of them add the caller's values to it, so a caller cannot see what the process gets.

## Decision

- `env` is a required option of `Command` and of `NodeCommand` ([ADR 0010](./0010-a-command-says-what-to-run-and-run-and-start-are-its-methods.md)). It is the whole environment of the process.
- The package adds nothing to it and reads nothing of `process.env`. A caller that wants its own environment writes `env: process.env`. A caller that adds a value writes `env: { ...process.env, LOG_LEVEL: 'error' }`.
- A value of `undefined` is left out, as `node:child_process` does.
- The `sh` of the keeper ([ADR 0004](./0004-a-started-process-ends-with-its-parent-also-when-the-parent-is-killed.md)) adds variables to the environment of its children: `PWD` in bash and dash, and `SHLVL` in bash (probed 2026-11-27, macOS `/bin/sh` and dash). The last exec of the keeper is `/usr/bin/env`, with `-u NAME` for each such variable that the caller did not give and `NAME=value` for each that the caller gave. The shell cannot fix them itself: the `exec` of bash rewrites `SHLVL`, so an unset one arrives as 0 and a given 7 as 6 (probed 2026-11-27). The process gets the caller's environment and nothing else. A Node.js process on macOS adds `__CF_USER_TEXT_ENCODING` to its own environment as it starts, which `/usr/bin/env` as the target does not show (probed 2026-11-27); that variable is the target's own, not this package's.

## Considered Options

- **The parent's environment by default, as the leaders do.** The package then reads the environment without a word at the call site, which `layer:island` forbids. A test that wants a clean `HOME` must know that it gets the parent's `HOME` unless it gives one.
- **The parent's environment plus the caller's values, as execa and coprocess do today.** The caller cannot remove a value of the parent, and cannot see the whole environment at the call site.
- **A required, whole environment.** This option was selected. It costs one property, `env: process.env`, at each call site that wants the parent's.

## Consequences

- `Coprocess` changes: today its `env` adds to the parent's environment (`extendEnv` of execa). After the move, each caller gives the whole environment. Its consumers add `...process.env` where they want it.
- The PATH lookup of the file uses the `PATH` of the given environment, as `node:child_process` does.
