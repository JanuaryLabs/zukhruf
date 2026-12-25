# A started process tells its exit apart from the end of its output, and a stop waits for the outputs at most its grace

Status: Accepted 2026-12-25 (backlog #10846).

Decision-makers: the session of #10846 on 2026-12-25, from the leaders and the probes, with the owner away; he can overrule it before a release.

A program can exit while its output stays open. A child that it left behind can hold the write side, and output that the caller has not read keeps the read side open. `ended` waits for both facts, the exit and the close of the outputs ([ADR 0016](./0016-a-started-process-gives-stdout-and-stderr-as-a-byte-stream-when-the-caller-asks-and-its-type-follows-its-stdio-options.md)), and nothing else told the exit. Two problems of a host came from that, both reproduced with 0.8.785:

- **The exit is not known.** A helper exited with code 3 while a child in its group held its stdout. Its host learned nothing for 60.1 s, and then gave up for a false reason, its own time limit. With `node:child_process` the exit was known after 0.1 s.
- **A stop has no limit.** A child that had left the group held stdout, `stop()` got the whole group, and it had not settled after 15 s. An aborted `run()` rejected only when such a child ended: after 7065 ms for a child of 7 s.

## The leaders

The scene for each: a shell starts a `sleep` of 4 s (6 s for Node.js and execa) that inherits stdout, prints one line and exits.

| Tool            | The exit                       | The end of the output              | A limit after the exit                                         |
| --------------- | ------------------------------ | ---------------------------------- | -------------------------------------------------------------- |
| Node.js 26.15   | `'exit'`, 81 ms                | `'close'`, 6030 ms                 | none                                                           |
| Go 1.26         | `Wait` with `StdoutPipe`, 2 ms | `Run` that collects, 4.0 s         | `WaitDelay` of 1 s: 1.0 s, with `ErrWaitDelay`                 |
| Python 3.13     | `Popen.wait()`, 0.0 s          | `communicate()`, 4.0 s             | `run(timeout=1)`: `TimeoutExpired` at 1.0 s                    |
| Bun 1.5.0       | `exited`, 2 ms                 | the text of stdout, 4012 ms        | none                                                           |
| Deno 2.8.3      | `status`, 7 ms                 | `output()`, 4004 ms                | none                                                           |
| Rust std, tokio | `wait` (read, not run)         | `wait_with_output` (read, not run) | none                                                           |
| execa 10.2.1    | only on its `nodeChildProcess` | the result, 6029 ms                | none: `timeout` and `cancelSignal` gave 6031 ms                |
| systemd         | not compared                   | not compared                       | SIGKILL to the whole control group, so no child escapes (read) |

Six of them name the exit apart. Go alone has a limit made for this case. It is one duration for "does not exit" and for "exits but leaves the pipes open", and it is off by default, because no fixed number suits every wait ([golang/go#50436](https://github.com/golang/go/issues/50436)). Its `ErrWaitDelay` comes only when no cancel came first (`exec.go:295`).

## Decision

- Every started process has `exited: Promise<End>`. It settles when the program has exited, whatever holds its output and whatever the caller has left unread. `ended` keeps its meaning: the exit, and the outputs closed. Both give the same end.
- Once the group is gone, a stop waits for the outputs at most the `grace` of the command, on its `clock`. Then it closes each output that is still open. So a stop takes at most two graces: one until the SIGKILL, one for the outputs.
- Added 2026-12-25 (backlog #10901): the limit covers the IPC channel of a `NodeCommand` too. At the limit the stop disconnects the channel, and an aborted `run()` disconnects it when the group is gone. A `next()` that waits then rejects with `ProcessEndedError`, which has the end of the stop, as when the process closes the channel. One case is left: when the group ended in the middle of a message, Node.js waits for the rest of it before it closes the channel, so a process outside the group that holds the channel still holds the stop, and an aborted `run()` (probed with Node.js 26.15.0).
- Settled 2026-12-25 (backlog #11027): that case is closed. A stop waits for the IPC channel at most the grace too, whatever Node.js does with it: then the stop settles with the end, and a `next()` that waits rejects with `ProcessEndedError`, after each whole message. An aborted `run()` rejects when the group is gone. After `disconnect()`, Node.js 26.15.0 never emits `'disconnect'` while the channel holds half a message, or while a handle that this program sent to the `child` of `admit` has no acknowledgement, also not when the other process ends. So when Node.js has not emitted it by the next tick, the package does two things, in this order:
  1. It emits `'internalMessage'` with `{}` on the child. Node.js waits for the rest of half a message with a listener of that event, so it closes the channel and emits `'disconnect'`. The next write of a process that holds the channel fails. Without the close, such a process that wrote on ended this program: Node.js read the bytes as the rest of the message, and its error, "Unable to deserialize cloned data.", was an uncaught exception (probed).
  2. When the channel is still open, a handle has no acknowledgement. The package then emits `'disconnect'` itself, lets this program end while the channel is open, and removes the `'disconnect'` listeners, those of the caller too, because Node.js emits a second one when the handle is acknowledged later (probed). A listener that the caller adds after the stop hears that event of Node.js. The package takes the `ERR_IPC_DISCONNECTED` that Node.js emits when the other end closes. Each other `'error'` goes to the listeners of the caller, or is thrown when there are none.
- The reliance of #11027: the documentation of `node:child_process` names `'internalMessage'` as an event for Node.js itself, which applications should avoid and which can change without notice. No supported API closes such a channel (probed: `stdio` has `null` for it, `subprocess.channel` has only `ref()`, `unref()` and `fd`, and `kill()` gives `false`). Only the close depends on the event: a stop settles without it, by the second step. The tests of #11027 are the guard, so a Node.js that changes the event shows as a red test. The design without the reliance is a channel that the package owns (backlog #11037).
- The limits of #11027, each of Node.js and each with a handle that has no acknowledgement (probed). The channel stays open until a process acknowledges the handle or the other end closes, so the messages that the other process sends after the stop still arrive, in `messages` too. When the channel also holds half a message, the first step does not close it, an acknowledgement does not close it either, only the end of the other side does, and a process that writes on still ends this program with "Unable to deserialize cloned data.". Before a stop, half a message alone is enough for that end, with `node:child_process` too.
- Added 2026-12-25 (backlog #11045): the two steps of #11027 also run with no stop, at the `'close'` of the child. When the program ends before it acknowledges a handle, Node.js 26.15.0 emits `'exit'` and `'close'` for the child and never `'disconnect'`, also when no other process holds the channel (probed). `ended`, a `next()` that waits and a start with a ready message then never settled. Now `ended` settles, and the other two reject with `ProcessEndedError`. The `'close'` comes when the program has exited and its outputs and the channel have closed, so there is one limit: a child that holds stdout or stderr still delays a `next()` that waits, and that start, until the child ends or a stop, when a handle has no acknowledgement (probed).
- At that limit the reader gets an ordinary end, after every byte that the group wrote. The bytes that a child outside the group wrote until then come too. The child lives on, and its next write fails.
- An aborted `run()` rejects when the group is gone, and closes its outputs then. It gives no output, so it has nothing to wait for.
- A `run()` that is not aborted, and `ended` with no stop, have no limit.
- There is no new option.

The close is a `push(null)` on the pipe, which is what Node.js itself does when the writers close it (`onStreamRead` in `lib/internal/stream_base_commons.js`). So `readline` gives a last line that has no newline, and then its iteration ends, and a `'stream'` gives `'end'`.

Before the close, the package reads what the group left in the pipe. A program that is busy gets its timer before it reads its pipes, so without that read a stop with a grace of 0 dropped bytes of the group. A turn of the event loop that brings no byte says that the pipe is empty. A child that writes without end can fill each turn, so the read stops at 16 MiB, which is more than a pipe holds (ADR 0016). A stdout, piped or a `'stream'`, whose reader has left that much unread is cut before the grace has passed, with an `OutputCutError` (backlog #10902).

## Considered Options

- **`ended` settles at the exit.** Callers read the output after `ended`, such as `stderrTail()` in three files of elt and in agent-plugin. At the exit that output can be incomplete.
- **An option for the second limit,** such as `outputGrace`. No caller asks for a value other than the grace, and Go has one duration too.
- **Close the outputs as soon as the group is gone.** What a child outside the group writes just after the group would be lost, and Go waits too.
- **An `OutputCutError` at the limit,** as at the 16 MiB limit. The reader has all that the stopped group wrote, so nothing is missing from the program that it started. The error also ended a program that had left a `readline` loop over the stream, because `readline` gives it as an `'error'` with no listener (probed).
- **`destroy()` in place of `push(null)`.** It drops the bytes that the stream holds, a waiting `lines()` never ends unless the `readline` interface is closed too, and that close drops a last line with no newline.
- **`exited` beside `ended`, and the grace as the limit.** This option was selected.

## Consequences

- A host that must react to the loss of its helper awaits `exited`. A host that reads the output of a helper that is over awaits `ended`.
- A caller that relied on a stop to wait for a child outside the group, until that child closed the output, now gets what comes in the grace. A caller that needs all of it does not stop the process: it waits for `ended`.
- `exited()` of a `Coprocess` settles at the close of the outputs, not at the exit, so its name now says something else than `exited` of a started process. Backlog #10900 renames it to `ended()` and settles what a pool worker gets.
- Settled 2026-12-25 (backlog #10900): `ended()` of a `Coprocess` settles at the close of the outputs, with the whole stderr tail, and a `Coprocess` has no `exited()`. A host that must react to the loss, such as a pool worker, gives `coprocess.process.exited`. A `receive()` or `request()` that waits rejects at the exit, after each whole line that the program wrote, with the tail read until then. A line that a child holds ready in stdout comes before that error too. So the job of a lost pool worker fails at the exit too: the pool itself does not end a run. The read at the exit, and the one before the close of a stop, end at a turn of the event loop that brings less than one full read of libuv (64 KiB), not at a turn that brings no byte: a child that writes a little in each turn held both open.
- A start with a ready line still waits for `ended` when the process ends before it is ready (backlog #10542).
- Settled 2026-12-25 (backlog #10991): a start with a ready line no longer waits for `ended`. It ends its wait at the exit, after each whole line that the program wrote, and rejects once it has stopped what is left of the group, which takes at most two graces. A line of a child that the package holds comes before the error too, so a child that writes on to stdout can delay the end of the wait with no fixed limit, and `signal` is the limit. That also ends the case of #10542, a program that leaves 200,000 bytes unread on a `'stream'` stderr. A `next()` of a `NodeProcess`, and a start with a ready message, wait for the exit and the end of the IPC channel ([ADR 0007](./0007-json-lines-and-messages-are-views-of-a-started-process-and-only-a-node-process-has-messages.md)).
- On Windows nothing changes: a run is stopped by execa, and `start()` has no Windows path (backlog #6161).

## Confirmation

- Tests, black-box through `Command`. Red on the code before this change (13 of 13), green after it.
  - `src/start.test.ts`: `exited` with a child of the group that holds a piped and a `'stream'` stdout, and with 150,000 bytes unread. A stop with the clock faked, while a child outside the group holds a piped stdout, a `'stream'` stdout, only a piped stderr or only a `'stream'` stderr: 1 ms before the grace the child still gets a line through, at the grace the stop gives the end, a waiting reader gets every line and an ordinary end, and the next write of the child fails.
  - `src/ref.test.ts`: a program that left a `readline` loop runs on; a child that writes without end does not hold the stop; a stop with a grace of 0 by a busy program gives every byte of the group, up to 4 MB in the pipe, also a last line with no newline.
  - `src/abort.test.ts`: an aborted `run()` with a grace of an hour, while a child outside the group holds both outputs.
  - `src/node-command.test.ts` (backlog #10901): the same two scenes while a child outside the group holds the IPC channel.
  - `src/node-command.test.ts` (backlog #11027): while a child outside the group holds the IPC channel, a stop and an aborted `run()` after the program was killed in the middle of a message, and a stop with a handle that no process has acknowledged. The caller ends by itself while that child lives on, and runs on when that child ends. It also runs on when that child sends messages after a stop in the middle of a message. An `'error'` of the child goes to the listener of the caller, or is thrown when there is none. The caller hears one `'disconnect'`, also when that child acknowledges the handle after the stop. Mutants in memory, each caught: no `'internalMessage'`; no emitted `'disconnect'`; an `'error'` listener that throws always, that hides each error, or that stays; no `unref()` of the channel; a second `'disconnect'`.
- Mutants in memory, each caught: `exited` at the close of the outputs; no close at the limit; an error, or a `destroy()`, in place of the ordinary end; a limit 100 ms shorter; no read before the close; no `resume()` of a pipe that `readline` paused; no bound on that read; a run that does not close its outputs, or that waits for them.
  - `src/node-command.test.ts` (backlog #11045): with no stop, a program that ends before it acknowledges a handle: a start with a ready message rejects, `ended` settles, a waiting `next()` rejects, and the caller hears one `'disconnect'`. Mutant in memory, caught: the two steps do not run at the `'close'`.
- 140 tests of four files passed ten times with a load average of 60 to 77 (Linux, Node.js 26.15.0). macOS is not run.
