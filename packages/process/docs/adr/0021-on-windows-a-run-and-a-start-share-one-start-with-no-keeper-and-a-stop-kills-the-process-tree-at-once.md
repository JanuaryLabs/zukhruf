# On Windows a run and a start share one start with no keeper, and a stop kills the process tree at once

Confirmed on 2026-12-27 by Ezz, after the release ("Keep them (Recommended)"): the decision stands.

Status: Accepted 2026-12-25 (backlog #10741).

Decision-makers: the session of #10741 on 2026-12-25, from the source of the leading tools and this package's ADRs, with the owner away; he can overrule it before a release.

`start()` ran its keeper in `/bin/sh` on every system, so it started nothing on Windows. `run()` had a Windows path of its own, with two defects, both probed on Linux with `process.platform` set to `win32`:

- **A missing program did not reject.** execa gives a name that it cannot find to `cmd.exe`, so the run ended with an exit code, not with `ProgramNotFoundError`.
- **A line break in an argument of a `.cmd` file** gave the `TypeError` of execa, which prints the value. [ADR 0017](./0017-starterror-is-a-family-and-the-leaf-says-whether-a-person-installs-the-program.md) promises a `StartError` with no value in it.

Windows has no POSIX `sh`, no process groups and no signal that a program can handle. Nothing in this ADR was run on Windows: each statement on Windows comes from source or from official docs.

## The leaders

| Tool           | A stop on Windows                                                            | The end with a killed parent                                                        | Source                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node.js 26.15  | TerminateProcess of the program alone                                        | a job object ends each child that is not `detached`, but not what that child starts | [process.c](https://raw.githubusercontent.com/nodejs/node/v26.15.0/deps/uv/src/win/process.c) lines 69-122 and 1082-1102, [process_wrap.cc](https://raw.githubusercontent.com/nodejs/node/v26.15.0/src/process_wrap.cc) lines 366-385                                                                                                                                                   |
| execa 10.2.1   | with `killDescendants`, `taskkill /T /F`                                     | that of Node.js                                                                     | [windows.md](https://raw.githubusercontent.com/sindresorhus/execa/main/docs/windows.md), `lib/terminate/kill-descendants.js:64`                                                                                                                                                                                                                                                         |
| Go 1.26        | TerminateProcess of the program alone; `WaitDelay` limits the wait for pipes | none in `os/exec`; job objects are in `x/sys/windows`                               | [exec.go](https://raw.githubusercontent.com/golang/go/go1.26.0/src/os/exec/exec.go) lines 278-303, [exec_windows.go](https://raw.githubusercontent.com/golang/go/go1.26.0/src/os/exec_windows.go) lines 55-78                                                                                                                                                                           |
| .NET, main     | `Kill(entireProcessTree: true)` finds the children by parent pid             | `KillOnParentExit`, a job object                                                    | [Process.Windows.cs](https://raw.githubusercontent.com/dotnet/runtime/main/src/libraries/System.Diagnostics.Process/src/System/Diagnostics/Process.Windows.cs) lines 864-904, [SafeProcessHandle.Windows.cs](https://raw.githubusercontent.com/dotnet/runtime/main/src/libraries/System.Diagnostics.Process/src/Microsoft/Win32/SafeHandles/SafeProcessHandle.Windows.cs) lines 115-142 |
| tree-kill      | `taskkill /pid N /T /F`                                                      | none                                                                                | [index.js](https://raw.githubusercontent.com/pkrumins/node-tree-kill/master/index.js) line 29                                                                                                                                                                                                                                                                                           |
| nx 24.1.1      | its own Rust addon kills the tree; `taskkill /T /F` in one place             | an `'exit'` handler kills the tree                                                  | [windows.rs](https://raw.githubusercontent.com/nrwl/nx/master/packages/nx/src/native/pseudo_terminal/process_killer/windows.rs), `dist/src/utils/kill-child-on-host-exit.js:37`                                                                                                                                                                                                         |
| tinypool, main | `child.kill()`, then SIGKILL after 1 s; the program alone                    | that of Node.js                                                                     | [process-worker.ts](https://raw.githubusercontent.com/tinylibs/tinypool/main/src/runtime/process-worker.ts) lines 52-62                                                                                                                                                                                                                                                                 |

A stop on Windows is a forced kill in all seven. None of the four that end a tree waits for a soft end.

## Decision

- `run()` and `start()` share one Windows start. There is no keeper and no process group.
- **The package finds the program**, on the `PATH` of the caller's `env`, through `which-command`, which execa uses too. It reads `PATH` and `PATHEXT` in any letter case. With no `PATHEXT`, or an empty one, the list is `.com;.exe;.bat;.cmd`, that of Go 1.26 (`src/os/exec/lp_windows.go:126`). It does not search the current folder for a name, as on macOS and Linux; Go stopped that search in 1.19 for safety. A program that is not found rejects with `ProgramNotFoundError`.
- **The package finds the interpreter of a script too** (#11076), with the same search, and gives execa the interpreter as the file and the script as an argument. execa would search on the `PATH` and `PATHEXT` of this program when `env` names none, and gives a name that it cannot find to `cmd.exe`, so the run ended with an exit code. The words of the shebang after the interpreter come before the script. The interpreter is the word after `env` or `env -S`, or the last part of a POSIX path. Any other name can hold spaces, such as `C:\Program Files\nodejs\node.exe`: the longest one that is a program is taken, or the one in double quotes. A missing interpreter rejects with `ProgramNotFoundError`, and one that is a script too with `ProgramNotExecutableError`.
- **A shebang that the package does not read rejects** with a `ProgramNotExecutableError` whose `path` is the script, because a person can correct that line: another option or a variable of `env`; a quote, a backslash, a `$` or a `#` in an argument, which `env -S` of GNU has a syntax for; a null byte; or no program. The message says which and prints no value. To read the syntax of `env -S` would be more code, and to pass such an argument on unread would start the program with one that the script did not mean.
- **What execa started and the package does not** is a program that the shebang does not name: for `C:/tools/node.exe` or `./node.exe`, execa took the `node.exe` of the `PATH`, and for `/opt/my node`, a `my node.exe`. execa also dropped the words after `env node`.
- The standard libraries of Go, Rust, Python and .NET read no shebang on Windows, but execa does, so a refusal of scripts would need the same read.
- **The Windows start adds two variables that the caller did not name**, `NoDefaultCurrentDirectoryInExePath=1` and an empty `PATH`. Without the first, `cmd.exe` searches the current folder for what a `.cmd` file calls, so a `node.exe` in `cwd` would run in place of the one on the `PATH`. Without the second, libuv gives the program the `PATH` of this program. When the caller names one of them, in any letter case, its value is kept, also an empty one. These are the exceptions to [ADR 0003](./0003-the-environment-is-a-required-input-and-the-process-gets-only-what-the-caller-names.md) that the package makes.
- **execa spawns the file, not `detached`.** It starts an `.exe` or a `.com` itself, and any other file through `cmd.exe` with quoted arguments. `cmd.exe` cannot get a line break, so a line break in the file or an argument of such a file rejects with `SpawnRefusedError`, which names the place and prints no value.
- **A stop is a forced kill of the process tree at once**, `taskkill /T /F` through `killDescendants` of execa. No program can save its state. The grace is then only the limit for the outputs and the IPC channel, on the `clock` of the command ([ADR 0020](./0020-a-started-process-tells-its-exit-apart-from-the-end-of-its-output-and-a-stop-waits-for-the-outputs-at-most-its-grace.md)). When the program is still there at the grace, because taskkill hangs or fails, the package kills the program itself.
- **A stop does not wait for the end of the tree kill.** It waits for the exit of the program, also after it kills the program at the grace. Then `stop()` waits for `ended`, the outputs and the IPC channel at most the grace, as on macOS and Linux.
- `signal(name)` ends the program alone, whatever the name. With `{ to: 'group' }` it ends the tree. SIGWINCH, SIGSTOP and SIGCONT throw.
- After a stop, the end is expected as `{ exitCode: 1 }`, not as a signal, because another process makes the kill.
- **The program ends with a killed parent, at once and with no grace**, because Node.js puts each child that is not `detached` in a job object that ends with the parent. What the program started can live on.
- There is no new export and no new option.

## Considered Options

- **A job object of the package now.** Only a job object ends everything that the program started with a killed parent, and also reaches it after the program has exited. Node.js has no call for it. `node:ffi` could make the calls, but it is experimental, a wrong signature crashes the host, and no test with a mocked platform finds that. It waits for a Windows machine (backlog #6161).
- **A keeper on Windows.** In Node.js it costs 54 MB for each process ([ADR 0004](./0004-a-started-process-ends-with-its-parent-also-when-the-parent-is-killed.md)), and in a single-executable application `process.execPath` is not `node`.
- **`detached: true`.** The program leaves the job object of Node.js and outlives its parent, and it loses the console of its parent.
- **A soft stop first.** CTRL_BREAK needs a process group and a shared console, and Node.js makes a group only together with `DETACHED_PROCESS`. No leader does it.
- **`forceKillAfterDelay` of execa for the grace.** It waits on a timer of Node.js, not on the clock of the command, and runs taskkill a second time.
- **One start for `run()` and `start()`, with a tree kill.** This option was selected.

## Consequences

- A program cannot save its state at a stop on Windows. A host that needs that asks the program through its stdin or its IPC channel first.
- The tree is found through the program. Once the program has exited, neither a stop, nor `signal(name, { to: 'group' })`, nor `close()` of a `Coprocess` reaches what it started.
- A stop can give the end while taskkill still runs. A program that exits at that moment can end taskkill too, because taskkill is a child in the same job object, and then a part of the tree lives on.
- For a `.cmd` file, `pid` is the pid of the `cmd.exe` that runs it. When the parent is killed, that `cmd.exe` ends, and the program behind it can live on.
- A `Socket` as stdin or stdout works only for a named pipe or a terminal. A TCP socket gives `SpawnRefusedError`.
- libuv adds ten variables of this program, such as `SYSTEMROOT` and `TEMP`, when `env` lacks them, so the environment is not exact on Windows. ADR 0003 lists them.
- A program that finds others by name gets no `PATH` unless `env` names one, such as a `.cmd` file that calls `node`.
- On Windows the program shares the console of a caller whose stdout or stderr it inherits, so the console gives it a Ctrl-C too. A caller does not pass that SIGINT on, because `signal('SIGINT')` ends the program at once.

## Confirmation

- `src/windows.test.ts` runs on Linux in a program that sets `process.platform` to `win32`, with stand-ins for `taskkill.exe` and `cmd.exe`. It proves which path is taken and with which arguments, and not what Windows does.
- **Not proven: only read or assumed, and backlog #6161 is the proof on a Windows machine:**
  - the job object ends the program with a killed parent;
  - taskkill /T /F ends a tree of programs that are not Node, and its order;
  - the end after a stop is `{ exitCode: 1 }`;
  - Node refuses SIGWINCH, and SIGSTOP and SIGCONT throw;
  - cmd.exe ends with 1 for an unknown name and searches the current folder;
  - Node gives the program the first of two names that differ in letter case;
  - endOutput and disconnect work on a named pipe that another process holds;
  - the quoted line reaches a real .cmd shim.
- Also only read, in the code under the package: `comspec`, `SystemRoot` and `windir` come from the environment of this program (execa and libuv). When this program has no `comspec`, libuv searches for `cmd.exe` in the folder of the command and then on the `PATH` of the program.
- Also not proven, and also for #6161: an empty `PATH` stops the copy of libuv, and the ten variables of ADR 0003 arrive; an app of the Microsoft Store starts as an interpreter, though it cannot be read, and so does one whose path holds a space; `cmd.exe` obeys `NoDefaultCurrentDirectoryInExePath`, and a Ctrl-C in the console reaches both the test runner of `@zukhruf/nx` and its test process ([nx ADR 0027](../../../nx/docs/adr/0027-the-test-runner-runs-the-tests-that-failed-in-the-last-run-first-then-every-other-test.md)).
