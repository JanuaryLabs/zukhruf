# StartError is a family, and the leaf says whether a person installs the program

Changed in part on 2026-12-25 (#11093): `SpawnRefusedError` has two more cases than the table below gives, and the package finds both before a process starts. One is a name in `env` that is empty or holds `=`. The other, on macOS and Linux, is a program whose path holds `=` when no `nice` is on a `PATH` to start it. The message gives the name only up to its `=`, and no value; the `code` of the cause is `ERR_INVALID_ARG_VALUE` for both ([ADR 0003](./0003-the-environment-is-a-required-input-and-the-process-gets-only-what-the-caller-names.md)).

Superseded in part on 2026-12-25 (#10741) for Windows. The package searches the `PATH` there too, for `run()` and for `start()`, so `ProgramNotFoundError` says where it looked. The Consequences below say that execa starts the file with no search, and that `start()` has no Windows path. A line break in the file or an argument of a program that starts through `cmd.exe`, such as a `.cmd` file, is a `SpawnRefusedError` that names the place and not the value, as for a null byte. The proof on Windows is still backlog #6161 ([ADR 0021](./0021-on-windows-a-run-and-a-start-share-one-start-with-no-keeper-and-a-stop-kills-the-process-tree-at-once.md)).

Changed in part on 2026-12-25 (#11076) for Windows: the package reads the first line of a script itself there, so two leaves have more cases than the table below gives. `ProgramNotFoundError` is also for a script whose interpreter is missing: the Consequences below say that such a script starts and ends with 127, which stays true on macOS and Linux. `ProgramNotExecutableError` is also for a script whose interpreter is a script too, with the interpreter as its `path`, and for a first line that the package does not read, with the script as its `path`; the `code` of the cause is `ENOEXEC` for both. This is read, not run on Windows, and backlog #6161 is the proof ([ADR 0021](./0021-on-windows-a-run-and-a-start-share-one-start-with-no-keeper-and-a-stop-kills-the-process-tree-at-once.md)).

Amended on 2026-12-25 (#10367), in four rules:

- **The search of the `PATH` skips an entry that the system cannot resolve** (`ELOOP`, `ENAMETOOLONG`) and goes on. Such an entry gave `SpawnRefusedError`, and one on the `PATH` of the calling program stopped each start with a raw error, because the keeper's `sleep` is searched there. The leaders differ: [`execvp` of FreeBSD](https://github.com/freebsd/freebsd-src/blob/main/lib/libc/gen/exec.c) names both codes as a property of the path it tries and goes on, as macOS, bash and Go's `LookPath` do; `execvp` of glibc stops. When no entry gives the program, the search answers with what it met: first a file that this user may not run, then the first entry that it could not resolve in a folder that it can enter, as `SpawnRefusedError`, and only then "missing". A folder of the `PATH` that cannot itself be resolved holds no program, so it counts as "missing". The entry can be the program itself, a broken link, and `ProgramNotFoundError` would say to install it, while a broken install must fail (Considered Options). FreeBSD keeps only `EACCES` that way and ends with `ENOENT` for the rest; here `ENOENT` is a leaf that hosts branch on. A file that the caller names by its path still gives `SpawnRefusedError`.
- **The search of the grace's `sleep` never fails a start.** The grace is optional, so each failure of that search, whatever its code, means "no `sleep` on this `PATH`", and the `PATH` of the target is tried next. The search does not ask for the folder of the calling program, which can be deleted, unless an entry of its `PATH` is relative.
- **No leaf carries a value of `env`**, in the message or in the cause, except a folder of its `PATH`, which says where the search looked. Node and execa quote an argument or a value that holds a null byte, and on Windows a null byte in the file quotes all arguments, because execa joins them into one string. The package looks for that byte itself, after the folder and before the file, because the `PATH` that the search reads is a value of `env` too. It rejects with a `SpawnRefusedError` that names the place, such as `file`, `env["TOKEN"]` or `args[1]`, and whose cause has the `code` of Node's error, `ERR_INVALID_ARG_VALUE`.
- **An empty file is a `TypeError` of the constructor of `Command`**, and no `StartError`: it is wrong on each machine.

Amended on 2026-12-25 (#10844): **a command with no `cwd`, or a relative one, whose calling program has lost its own folder rejects with `WorkingDirectoryError`.** When `process.cwd()` throws, because that folder is deleted and Node has not kept its path, its error is the `cause`, and the message names the folder of the program, not `cwd`. No absolute folder is known then, so the field `cwd` has what the caller gave, or `.`; in each other case it is absolute. A command with an absolute `cwd` does not ask for that folder.

Status: Accepted 2026-12-25 (backlog #10255).

Decision-makers: Ezz, on 2026-12-25. To "make it a family with a marked program-is-missing leaf and move the 7 packages that split it by hand?" he said "Yes, in this batch". To a marked `ProgramNotExecutableError` and an unmarked `WorkingDirectoryError` beside it he said "Yes, both". The process session of 2026-12-25 decided the `spawnargs` rule below from the leaders.

`StartError` was one class with the message `<name> could not start`. Its `cause` held the reason. A host that wants one line for "install the program" and a stack for the rest had to read the `code` of the cause, and hosts did so in 8 places of 7 packages. That code is ambiguous. Node gives `ENOENT` for a missing program and also for a missing `cwd` ([child_process](https://nodejs.org/api/child_process.html#child_processspawncommand-args-options)), so each of the 8 places read a missing folder as a missing program.

The mark of an operational error is on a class ([errors ADR 0006](../../../errors/docs/adr/0006-a-class-says-that-a-person-can-fix-its-error-and-report-gives-a-host-the-message-or-the-stack-text.md)), so the two kinds need two classes.

## The leaders

| Leader               | A missing program and one that is not executable                  | A bad folder                                            | The arguments in the error                                                                                    |
| -------------------- | ----------------------------------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Go 1.26 `os/exec`    | `ErrNotFound`; for a path, `fs.ErrNotExist` or `fs.ErrPermission` | Looked at before the start: `chdir /gone/dir: …`        | None: `exec.Error` holds only `Name` and `Err`                                                                |
| Python 3.13          | `FileNotFoundError` and `PermissionError`                         | The error names the folder, also with a missing program | None                                                                                                          |
| Rust 1.100 `Command` | `NotFound` and `PermissionDenied`                                 | `NotFound` too                                          | None                                                                                                          |
| execa 10.2           | `code` of one `ExecaError`                                        | Looked at after a failure, with `stat` only             | In the message, `command` and `escapedCommand`, on purpose; and in the `spawnargs` of Node's error in `cause` |

## Decision

- `StartError` is an abstract family ([errors ADR 0005](../../../errors/docs/adr/0005-a-class-with-subclasses-is-an-abstract-family-and-only-a-leaf-is-thrown.md)) with four leaves:

  | Leaf                        | Operational | When                                                           | Field  |
  | --------------------------- | ----------- | -------------------------------------------------------------- | ------ |
  | `ProgramNotFoundError`      | yes         | The search of the file gives `ENOENT` or `ENOTDIR`             | `file` |
  | `ProgramNotExecutableError` | yes         | The search gives `EACCES`, or finds what is no file            | `path` |
  | `WorkingDirectoryError`     | no          | The process cannot enter its `cwd`                             | `cwd`  |
  | `SpawnRefusedError`         | no          | Any other failure of the search, and each failure of the spawn | none   |

- The order is folder, file, system. The folder comes first because a relative file is looked up from it, so a missing folder makes the file missing too.
- The folder is looked at only after a failure, so a good start costs nothing more. One call tells the cases apart: `access('<cwd>/', X_OK)` gives `ENOENT` for a missing folder, `ENOTDIR` for a file and `EACCES` for a closed folder (probed 2026-12-25, Node 26.15.0 on Linux). `stat` alone, as in execa, misses the closed folder, and without the slash an executable file passes.
- `WorkingDirectoryError` is not operational: the calling program chooses the folder. A host that takes the folder from a person wraps the error in a marked class of its own.
- Each leaf keeps `cause`, the error underneath with its `code`. No leaf has a `code` field, because the class says it.
- The message of a leaf names the file or the folder, and for an operational leaf also what to do.
- **No leaf carries the arguments, in the message or in the cause.** Node adds `spawnargs`, all arguments of the command, to an error that it gives in the `error` event (`EMFILE`, `EAGAIN`, `ENOENT`), and prints them for an uncaught error. The package deletes that field from the error before it becomes a `cause`; the class, message, `code`, `errno`, `syscall`, `path` and stack stay. This follows Go, whose error has the name and the reason only. execa prints the command on purpose, and [ADR 0013](./0013-a-caller-throws-exiterror-for-an-end-that-it-does-not-accept.md) already refuses that here, because arguments can hold prompts or secrets. The causes of the other three leaves on macOS and Linux come from the file system and have no such field.

## Considered Options

- **One marked leaf for a missing and a not executable program.** The tofu tests of `@zukhruf/nx` skip when tofu is missing and must fail when its install is broken, so that host would read the code again.
- **A `code` or `reason` field on one class.** The mark is on a class, and the leaves have different fields.
- **The folder inside `SpawnRefusedError`.** Its `cwd` would be empty for `E2BIG`, and "the system refused" is false for it.
- **A look at the folder before each start,** as Go does. Each good start pays for it, and the folder can go away between the look and the start.
- **A new error in place of Node's, without `spawnargs`.** It loses the stack and the class of the error, and the package would keep a list of Node's fields.
- **A family with four leaves.** This option was selected.

## Consequences

- `catch (error) { if (error instanceof StartError) … }` works as before, and `error.cause` still has its `code`. `error.name` is now the name of the leaf, and nobody constructs a `StartError`.
- A path below a file (`ENOTDIR`) counts as missing. The hosts threw it again before.
- A folder of the `PATH` that is closed to this user makes a missing name `ProgramNotExecutableError`, as `execvp` gives `EACCES` for it.
- A script whose interpreter is missing starts and ends with 127, and a broken binary with 126. That is an end, not a `StartError` ([ADR 0002](./0002-a-run-gives-its-end-as-a-value-an-exit-code-or-a-signal-and-rejects-only-when-the-process-cannot-start-or-its-signal-aborts.md)).
- **Windows is not proven (#6161).** There, execa starts the file and the package does no search. An `ENOENT` of the spawn is `ProgramNotFoundError`, with a message that does not say where it looked, and any other failure is `SpawnRefusedError`. On Linux only that branch ran, with `process.platform` changed. `access` does not test the permission to enter a folder on Windows, and `start()` has no Windows path.
- This supersedes ADR 0002 in part: the class that a failed start rejects with. Its two rules stay: the file is looked at before the start, and 126 and 127 are ends.

## Confirmation

`src/start-error.test.ts` holds one row for each case, for a run and for a start, with the whole message, the kind that `report` gives, and that no argument prints through `report` or `util.inspect`. The `EMFILE` test runs a program with a limit of 128 files, because only an error of the `error` event has `spawnargs`.
