# Process

A process that this program starts, from its start to its end: a run that waits for the end, or a started process that this program keeps and talks to. The package owns how a process starts, ends, stops and is ready. The command, its arguments and its environment come from the caller.

## Language

**Command**:
What to run: a file, its arguments, its environment, its folder, its grace and its name. A command starts nothing until `run()` or `start()`, and it can run or start more than once.
_Avoid_: Cmd, job, spec

**Run**:
One process that this program starts and waits for until it ends. It gives the end and the output. `run()` of a command makes a run.
_Avoid_: Exec, call

**Started process**:
A process that this program starts and keeps until it ends or until this program stops it. `start()` of a command gives one.
_Avoid_: Child, subprocess, worker (for the process itself)

**End**:
How a process ended: an exit code, or the signal that ended it. A process has one end, and it has it once.
_Avoid_: Exit status, result (for the end alone)

**Exit**:
The moment that the program of a started process is gone, as the `'exit'` event of Node.js. Another process can still hold its outputs then. `exited` gives the end at the exit, and `ended` gives it when the outputs have closed too, as the `'close'` event of Node.js.
_Avoid_: Close (for the exit alone)

**Output**:
What a run printed: its stdout, its stderr, and all of both in one text, which keeps the order of each stream and not the order between them (ADR 0019).

**Stop**:
SIGTERM and then SIGCONT to the process group of a started process, and SIGKILL to the group after the grace. Once the program has exited and no member of the group can run on, a stop closes each output that is still open after the grace, and disconnects the IPC channel of a `NodeCommand` that is still connected then. On Windows, which has no process groups, a stop kills the program and what it started at once, and the rest is the same.
_Avoid_: Kill (for the two steps together)

**Grace**:
The time from SIGTERM to SIGKILL in a stop, and the longest time that a stop then waits for the outputs and for the IPC channel of a `NodeCommand`. On Windows a stop has no SIGTERM, so the grace is only that longest time. 5 seconds unless the caller gives one.

**Signal** (of a started process):
One signal sent to the program alone, or, when the caller asks for it, to each member of its process group (ADR 0015). It reaches only a program, or a member, that has not ended. On Windows, each signal that does not throw ends the program, or the program and what it started.
_Avoid_: Kill (for a signal that does not end the program)

**Inherited stream**:
A stdout or stderr of a started process that is the stdout or stderr of this program, so a person at the terminal sees it. A started process has no inherited stdin.

**Parent**:
The program that started the process. A started process ends when its parent ends, also when the parent is killed.

**Unref'd process**:
A started process that does not keep its parent running: the parent ends when its other work ends. The process still ends with its parent. A new started process is ref'd.
_Avoid_: Daemon, background process (both live on after the parent)

**Ready**:
The moment that a started process says it can work: a line on its stdout, or a message on its IPC channel. `start()` of a command resolves at that moment.
_Avoid_: Healthy, up, listening (for the moment itself)

**Node process**:
A started process that runs a module of JavaScript source in its own Node.js, with an IPC channel back to its parent. Only a Node process has messages.

**Message**:
A value that a Node process sends to its parent over the IPC channel, or that the parent sends to it.

**Coprocess**:
A started process that its parent talks to over its stdin and stdout, one JSON value on each line, as with `coproc` in bash. Each value that the parent sends has a JSON text; `undefined` and a function have none. `Coprocess` is the JSON-lines view of a started process.

**Stderr tail**:
The last 16 384 characters of the stderr of a started process whose stderr is piped, or of a run in an `ExitError`. The errors of a started process carry it. A run keeps all of its stderr.

**Byte stream** (of a started process):
The stdout or stderr of a started process as the bytes that it wrote, for the caller to read: `stdout: 'stream'` or `stderr: 'stream'`. A byte stream has no lines and no tail, because the caller reads it. A caller that destroys it, or leaves a `for await` loop over it, closes the pipe.
_Avoid_: Raw output, pipe (for the stream itself)

**Accepted end**:
An end that the caller of a run accepts, such as exit code 0. For any other end, the caller throws an `ExitError`.

**Missing program**:
A program with no file at its path, or whose name is not on the `PATH` of the environment of the command. On Windows, the interpreter that a script names can be the missing program too. A person installs it.
_Avoid_: Command not found (a shell says it with exit code 127, which is an end)

**Not executable program**:
A program that this user may not run: it has no execute permission, it is not a file, or a folder above it is closed. On Windows, also a script whose interpreter is a script too, or whose first line the package does not read. A person corrects it.

**Refused start**:
A start that was not made for a reason other than a missing program, a not executable program, or a missing or closed folder: the system refuses it, such as one whose arguments pass its limit; the package refuses, before the system is asked, a null byte in the file, an argument or a value of `env`, a name in `env` that is empty or holds `=`, a file whose path holds `=` when no `nice` is on a `PATH` to start it, and on Windows a line break that `cmd.exe` would get; or the program's own file on the `PATH` cannot be resolved, such as a link to itself.
_Avoid_: Failed run (a run that ended with an exit code did start)
