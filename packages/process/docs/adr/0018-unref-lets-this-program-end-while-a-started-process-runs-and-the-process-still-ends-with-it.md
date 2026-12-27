# unref() lets this program end while a started process runs, and the process still ends with it

Confirmed on 2026-12-27 by Ezz, after the release ("Keep them (Recommended)"): the decision stands.

Changed in part on 2026-12-25 (#11092) for the moment that the grace for the outputs begins. The note of #10846 below says that a child that left the group holds a stop, and so the program, for at most the grace after the group is gone. After a SIGKILL, a killed member that its parent has not reaped yet can still be in the group ([ADR 0005](./0005-a-stop-sends-sigterm-to-the-process-group-and-sigkill-after-a-grace-of-5-seconds.md)). So that grace begins once the program has exited and no member of the group can run on ([ADR 0020](./0020-a-started-process-tells-its-exit-apart-from-the-end-of-its-output-and-a-stop-waits-for-the-outputs-at-most-its-grace.md)).

Superseded in part on 2026-12-25 (#10741) for Windows. `start()` has a Windows path, and its process has `ref()` and `unref()`, with no lifeline to release. The Consequences below ask that the process ends with its parent first. By the source of libuv the program does, at once and with no grace, because a job object of Node.js holds it. What the program started can live on ([ADR 0021](./0021-on-windows-a-run-and-a-start-share-one-start-with-no-keeper-and-a-stop-kills-the-process-tree-at-once.md)).

Changed in part on 2026-12-25 (backlog #10846), by the session of #10846 from the leaders and the probes, with the owner away, for how long a child holds a stop: a child that left the group and keeps an output open holds the stop, and so the program, for at most the grace after the group is gone. The Decision below, and the note of #10618, say that a quiet child, or one that writes while the caller keeps up, holds it until the child closes the output or ends. That is no longer true. A wait for `exited`, as one for `ended`, does not keep the program running after `unref()` ([ADR 0020](./0020-a-started-process-tells-its-exit-apart-from-the-end-of-its-output-and-a-stop-waits-for-the-outputs-at-most-its-grace.md)).

Changed in part on 2026-12-25 (backlog #10618), by the session of #10618 with the owner away, for which child holds a stop: a caller that destroys a `'stream'` output, or leaves a `for await` loop over it, closes the pipe, so a child that left the group no longer holds the stop, and so the program, through that output. The Decision below says that a child that writes after the caller has left its loop holds it. That is no longer true, because such a stop could wait for ever: with a child that wrote without end it had not settled after 8 s. A quiet child, and one that writes while the caller keeps up, hold it as before. The reasons and the tests are in [ADR 0016](./0016-a-started-process-gives-stdout-and-stderr-as-a-byte-stream-when-the-caller-asks-and-its-type-follows-its-stdio-options.md).

Status: Accepted 2026-12-25 (backlog #10344).

Decision-makers: the session of backlog #10344, on 2026-12-25, from the leaders, the probes below and `Client` of `@zukhruf/ssh`. Ezz was away, and he can overrule it before the release.

A program can start a helper process that it uses from time to time: a model that answers requests, a signed-in session. While the helper is idle, it must not keep the program running. The event loop of Node.js runs while something holds it, and a started process holds it with up to five handles. A caller reached none of them except its own stdin and byte streams, so the program ran until the helper ended.

A probe of 2026-12-25 (Node.js 26.15.0, Linux) left one handle of a started process ref'd at a time:

| Handle                                                                                                           | Keeps the program running                                   |
| ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| the child process                                                                                                | yes                                                         |
| the lifeline, fd 3 ([ADR 0004](./0004-a-started-process-ends-with-its-parent-also-when-the-parent-is-killed.md)) | yes                                                         |
| the pipe of stdout, the pipe of stderr                                                                           | yes, each                                                   |
| the pipe of stdin                                                                                                | no; only a write that the process does not read, until then |
| the IPC channel of a Node process                                                                                | yes                                                         |
| a stream that is 'ignore', 'inherit' or a socket                                                                 | the package has no handle for it                            |

## The leaders

| Leader         | The process that does not hold its parent           | What it covers                                                             |
| -------------- | --------------------------------------------------- | -------------------------------------------------------------------------- |
| Node.js 26     | `ref()` and `unref()` of `ChildProcess`             | the process handle alone; the caller also unrefs each pipe and the channel |
| Deno           | `ref()` and `unref()` of `ChildProcess`             | the process and its piped stdout and stderr                                |
| Bun            | `ref()` and `unref()` of `Subprocess`               | the process and its piped stdio                                            |
| tinyexec 1.6.0 | the start option `persist`                          | a daemon: the process lives on, and its stdio must not be piped            |
| execa 10.2.1   | none; `nodeChildProcess.unref()` reaches Node's own | the process handle alone                                                   |

The three runtimes with an event loop put the pair on the started process, ref'd at first. `Client` and `ControlMaster` of `@zukhruf/ssh` have the same pair, and `RefCount` of `@zukhruf/async` takes any object that has it.

## Decision

- Each started process has `ref()` and `unref()`, whatever its stdio. A new process is ref'd.
- `unref()` releases every handle of the process together: the child, its open pipes, the lifeline and the IPC channel. `ref()` takes them back. A part of them could never work, because a caller does not see the lifeline.
- **An unref'd process is a helper, not a daemon.** It ends with this program, as [ADR 0004](./0004-a-started-process-ends-with-its-parent-also-when-the-parent-is-killed.md) says. That rests on the OS, which closes the lifeline when the program ends in any way, and not on the event loop: `unref()` closes nothing. The process group gets SIGTERM, and SIGKILL after the grace. The exit of the program does not wait for it.
- `stop()` keeps the program running until it gives the end, also for an unref'd process. It holds a `RefCount` on an `IdleHandle` of its own. After the SIGKILL no timer is left, and the exit of an unref'd child holds nothing, so without the hold the program ends first and the end is lost. The hold is safe only because a stop does not wait for the reader of a `'stream'` output, and reads on from it until too much of it is unread ([ADR 0016](./0016-a-started-process-gives-stdout-and-stderr-as-a-byte-stream-when-the-caller-asks-and-its-type-follows-its-stdio-options.md)). A child that left the group and keeps an output open holds the stop, and so the program, until it closes that output or ends, or until about 16 MiB of a `'stream'` are unread. So a quiet child holds it, and so does one that writes while the caller keeps up or after the caller has left its loop.
- `ended`, a wait for a line and a wait for a message do not keep the program running after `unref()`, because a promise holds nothing. A caller that waits holds the process: `new RefCount(started).hold()`.
- After the end of the process, both methods do nothing. A destroyed socket is left out, because `ref()` of a `net.Socket` with no handle adds a listener for a connect that never comes.
- `run()` gives no process, so a run has neither method. A `NodeProcess` and a `Coprocess` have them on their `process`.

## Considered Options

- **A start option, such as `ref: false`** (`spawn` of `@zukhruf/docker`). The state changes while the process runs: idle, then a request, then idle again. An option cannot be taken back for the request.
- **A separate type for an unref'd process.** For the same reason. No member is valid in only one of the two states, so a type has nothing to rule out.
- **Only for a process with no pipes,** as tinyexec. Its child lives on and fails at its next write to a pipe whose reader is gone. Here the process ends with the program. The rule would shut out each coprocess and each ready line.
- **Unref'd from the start.** Each program that waits for `ended` would end early, with exit code 13. The three runtimes start ref'd.
- **`ref()` inside `stop()`,** with no hold of its own. A `RefCount` of the caller that releases its last hold during the stop unrefs the process again, and the end is lost (probed: exit code 13).
- **The `ChildProcess` for the caller.** The caller would have to know the keeper's fd 3.
- **A pair of methods on each started process.** This option was selected.

## Consequences

- `const work = new RefCount(started)` makes a started process that keeps the program running only for a request in flight.
- A write to stdin, or a message on the IPC channel, that the process does not read keeps the program running until the process reads it, also after `unref()`: libuv counts the open write, and Node.js has no way to release it.
- A process with stdout or stderr `'inherit'` has the stream of this program until its own end. What reads that stream, such as a pipe in a shell, waits for the process after the program has ended, for up to the grace.
- The program can end while the process is in its grace. Nobody is left to read the end then.
- On Windows nothing changes: `start()` runs the keeper in `/bin/sh` and has no Windows path (backlog #6161), so there is no started process to unref. A Windows path must end the process with its parent before it can have `unref()`.
- `ProxyCommandTransport` of `@zukhruf/ssh` refs and unrefs a child and its two pipes by hand.

## Confirmation

- The probes of 2026-12-25 with the source of the package, on Linux with Node.js 26.15.0. An unref'd process that ignores SIGTERM, with a grace of 1000 ms, was gone 1001 ms after its parent ended by itself, 1004 ms after a `process.exit()` and 1006 ms after a SIGKILL of the parent. `stop()` gave `{ signal: 'SIGKILL' }` after 1004 ms, also with a `RefCount` hold released during the stop. macOS is not probed.
- The same stop before the hold: "unsettled top-level await", exit code 13.
- `src/ref.test.ts` runs a program of its own in each test, because only the exit of a program tells what kept it running. It covers:
  - `unref()` with piped stdio, with byte streams, with an IPC channel, and with stdio that is ignored; a process with no `unref()`; `ref()` after `unref()`, also when a child of the process still has its stdout.
  - The end of the process and its child after a normal exit, a `process.exit()` and a SIGKILL of the program.
  - The hold of `stop()`, of the disposal and of an abort, and that of `stop()` when a `RefCount` releases its last hold during it. A stop with a `'stream'` output that nobody reads, that a child outside the group still writes, with no reader, with one that keeps up and with a slower one, or that its reader leaves during the stop; the bytes that the stream still gives; and the end of the program after it.
  - A wait for `ended`, for a line and for a message, none of which holds the program; a `RefCount` hold for a request.
  - Both methods after stdin has closed and after the end of the process.
- No test covers inherited stdio or a socket of the caller as stdio, a write that the process does not read, or macOS.
- Node.js: `ChildProcess.prototype.unref` in [lib/internal/child_process.js](https://github.com/nodejs/node/blob/v26.15.0/lib/internal/child_process.js) touches the process handle only, and `Socket.prototype.ref` in [lib/net.js](https://github.com/nodejs/node/blob/v26.15.0/lib/net.js) waits for `connect` when the socket has no handle.
