# @zukhruf/process

> **In build (backlog #6077).** `Command#run`, `Command#start`, `NodeCommand` and `Coprocess` are built. The consumers in this repository moved from `@zukhruf/coprocess` and the `process` area of `@zukhruf/testing`, and both were deleted (backlog #6155). elt (backlog #6158) and sdk-it (backlog #6156) moved; context-compiler moves next (backlog #6157), and deepagents and text2sql have their own items (backlog #6159, #6160).

Start a process of this machine and know how it ends. A `Command` says what to run: the file, its arguments, the environment, the folder. `command.run()` runs it to its end and gives its exit code or signal and its output, with no throw at a non-zero exit. `command.start()` gives a started process: it resolves when the process is ready, it stops the process group with SIGTERM, SIGCONT and then SIGKILL (on Windows it kills at once), and the process ends with its parent, also when the parent is killed. A `Coprocess` talks to a started process in JSON lines, and a `NodeCommand` runs JavaScript source in its own Node.js with messages.

The package replaces `@zukhruf/coprocess` and the `process` area of `@zukhruf/testing`, which moved here and were deleted ([ADR 0001](./docs/adr/0001-one-package-starts-a-process-for-a-run-and-for-a-started-process-and-coprocess-and-the-test-worker-move-into-it.md)).

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```sh
npm install @zukhruf/process
```

```ts
import { Command } from '@zukhruf/process';

const lint = await new Command('npx', ['eslint', 'src'], {
  env: process.env,
  clock: globalThis,
}).run();
if (lint.exitCode !== 0) console.error(lint.output);
```

## Say what to run

`new Command(file, args, options)` holds what to run, and starts nothing. `options` are `env` and `clock` (both required), `cwd`, `grace` and `name`. The clock runs the grace, as [root ADR 0004](../../docs/adr/0004-a-library-that-waits-takes-the-clock-as-an-input.md) asks of each library that waits: an app gives `globalThis`, and a test can give the clock of `@sinonjs/fake-timers`. Whether a process is gone is read in real time, whatever the clock ([ADR 0005](./docs/adr/0005-a-stop-sends-sigterm-to-the-process-group-and-sigkill-after-a-grace-of-5-seconds.md)). A command can run or start more than once, as a pool does when it replaces a worker. What belongs to one call, the `signal`, the `input` and the ready line, goes to `run()` or `start()` ([ADR 0010](./docs/adr/0010-a-command-says-what-to-run-and-run-and-start-are-its-methods.md)).

## Run a command to its end

`command.run({ input, signal })` resolves when the process has ended and its streams have closed. It gives the end and the output ([ADR 0002](./docs/adr/0002-a-run-gives-its-end-as-a-value-an-exit-code-or-a-signal-and-rejects-only-when-the-process-cannot-start-or-its-signal-aborts.md)).

```ts
const status = new Command('git', ['status', '--porcelain'], {
  env: process.env,
  clock: globalThis,
  cwd: repository,
});
const run = await status.run();
// run.exitCode is 0, or run.signal names the signal that ended it.
// run.stdout, run.stderr, and run.output with all of both.
```

- The end is `{ exitCode }` or `{ signal }`. A non-zero exit code is a value, not a rejection.
- The text is not trimmed. `stdout` keeps its last newline.
- `output` keeps the order of each stream, but not the order between stdout and stderr, because they are two pipes. For that order, give the process one pipe: run `new Command('/bin/sh', ['-c', 'exec "$0" "$@" 2>&1', file, ...args], options)` and read `stdout`. A missing `file` then ends with 127, and is no `StartError` ([ADR 0019](./docs/adr/0019-output-of-a-run-keeps-the-order-of-each-stream-and-not-the-order-between-stdout-and-stderr.md)).
- The output has no size limit: a run keeps all of it, as Go's `cmd.Output()` does.
- `input` goes to stdin, and then stdin ends. Without `input`, stdin ends at once.
- `env` is required, and on macOS and Linux the package adds nothing to it. Write `env: process.env` to pass your own. Two cases differ from `env` there. A variable whose name is no shell name, such as `INPUT_REPO-TOKEN`, does not reach the process where `/bin/sh` is dash, as on Debian and Ubuntu. And when this program runs under coverage, Node.js gives the process `NODE_V8_COVERAGE` unless `env` names it. On Windows the package adds two variables, each unless `env` names it in any letter case: `NoDefaultCurrentDirectoryInExePath=1`, so that `cmd.exe` does not search the current folder, and an empty `PATH`, so that the process does not get the `PATH` of this program. So name a `PATH` there for a program that finds others by name, such as a `.cmd` file that calls `node`. [ADR 0003](./docs/adr/0003-the-environment-is-a-required-input-and-the-process-gets-only-what-the-caller-names.md) says how each variable passes the shell that starts the process.
- An abort of `signal` stops the process and rejects with the reason of the signal.

### Throw at an end that you do not accept

The caller says which ends it accepts, and throws `ExitError` for any other end ([ADR 0013](./docs/adr/0013-a-caller-throws-exiterror-for-an-end-that-it-does-not-accept.md)):

```ts
const run = await status.run();
if (run.exitCode !== 0) throw new ExitError('git status', run);
// git status ended (exit code 128): fatal: not a git repository
```

`new ExitError(name, run)` names the process and the end and has the stderr tail, never the arguments, because they can hold prompts or secrets. It holds `end` and `stderr`, so a caller that catches it can read the exit code. `git diff --no-index` exits with 1 when the files differ, so its caller accepts 0 and 1 and throws only for the rest.

An `ExitError` is operational: `report` of [@zukhruf/errors](../errors/README.md) gives a host its message with no stack. **A host that prints it prints the output of the command**: the message holds the stderr tail, up to 16 KiB, as the command wrote it but without its final line end, because the host ends the line. `stderr` keeps that line end. (`report` cuts the middle out of a message of more than 10,000 characters.) For a command whose stderr can hold a secret, give only the end: `new ExitError(name, { exitCode: 1 })` has no stderr in its message.

## Start a process and wait until it is ready

`command.start({ ready, signal, stdin, stdout, stderr })` starts the process and resolves when it is ready: at the first line of stdout that `ready.line` names ([ADR 0006](./docs/adr/0006-a-started-process-is-ready-at-a-line-or-a-message-that-the-caller-names-and-an-end-before-it-rejects.md)). Without `ready`, it resolves after the start.

```ts
const owner = new Command(process.execPath, ['owner.js', path], {
  name: 'owner',
  env: process.env,
  clock: globalThis,
});
await using holding = await owner.start({
  ready: { line: 'holding' },
  signal: t.signal,
});
```

- `line` is a string that a whole line equals, or a regular expression that a line matches.
- `readyLine` of the started process is the whole line that matched, so a caller takes the port or the URL out of it, with a regular expression or `JSON.parse`. The process has it only when the start was given a `ready.line`, and the type says so.
- When the program exits before it is ready, the start rejects with `ProcessEndedError`, which holds the end and the stderr tail read until the exit. Each whole line that the program wrote comes first, so a ready line written just before the exit still resolves the start. A child that holds stdout or stderr and writes nothing to stdout does not delay the error for as long as it lives: the start first stops what is left of the group, as `stop()` does, so such a child outside the group delays it by at most one grace. A whole line of a child that the package holds comes before the error too, so a child that writes on to stdout can delay the error with no fixed limit, and the `signal` is the limit.
- The wait has no time limit of its own. The `signal` is its limit; in a test, give `t.signal`.
- `lines()` of the started process gives the lines of stdout from the first one, also those that came before the call. While the program runs and no caller iterates `lines()`, the package reads on until 1,024 lines wait. The process then waits at its write, as with a pipe in a shell; give `stdout: 'ignore'` for a process that writes much to stdout that nobody reads. The 1,024 lines have no limit in bytes, and output with no line end has no limit at all.
- Once the program has exited, the package holds about 16 MiB more of stdout that no caller has taken as a line, so `ended` needs no reader for less than that. The bytes of a line that has no end yet count too, also while a caller waits for it. At that limit a process that still writes, such as a child that the program left behind, waits until a caller has taken enough lines to be below it again, and so does `ended`; when the 16 MiB are one line with no end, both wait for a stop. A stop closes the pipe at that limit once the program has exited and no member of the group can run on. `lines()` then gives each reader every whole line held and fails with an `OutputCutError`; a last line that the cut left unfinished is dropped. A caller that keeps up is cut only in a line of about 16 MiB or more.
- Each line that a caller took is kept for the life of the started process, so a later `lines()` gives every line from the first one. This has no limit: the memory grows with all the lines read. For a process that writes much for a long time, read the bytes with `stdout: 'stream'`, which keeps nothing that was read.
- `stdin` and `stdout` can also be a `net.Socket` that the process gets as its own, as `sshd -i` needs for each connection. A ready line needs `stdout: 'pipe'`, the default, and the type allows `ready` only then.
- The options type the started process, as Bun's `Subprocess<In, Out, Err>` ([ADR 0016](./docs/adr/0016-a-started-process-gives-stdout-and-stderr-as-a-byte-stream-when-the-caller-asks-and-its-type-follows-its-stdio-options.md)): it has `stdin`, a `Writable`, only with `stdin: 'pipe'`, `lines()` only with `stdout: 'pipe'`, and `stderrTail()` only with `stderr: 'pipe'`. So `start({ stdin: 'pipe', stdout: 'inherit' })` gives a `stdin` that is never null, and a read of a stream that the process does not pipe does not compile. `Process` alone is any started process; the default start gives a `Process<'pipe', 'pipe', 'pipe'>`.
- `stdout` and `stderr` of a `Command` can be `'inherit'` (a `NodeCommand` keeps its stdout piped, so only its `stderr`): the process writes to those of this program, so a person at the terminal sees a compiler or an installer while it runs. Run it to its end with `await (await command.start({ stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' })).ended`. stdin has no `'inherit'`: the process is in its own session, so it would read the terminal beside the shell. Ctrl-C reaches this program, not the process; send it on with `started.signal('SIGINT')`. On Windows do not send it on: the console gives the Ctrl-C to the process too, and `signal()` ends it at once ([ADR 0011](./docs/adr/0011-a-started-process-can-write-to-the-stdout-and-stderr-of-this-program-and-never-reads-its-stdin.md)).

## Read stdout or stderr as bytes

`stdout: 'stream'` gives `stdout`, a `Readable` of the bytes of stdout, for a protocol that is not lines, such as the `Content-Length` frames of LSP. `stderr: 'stream'` gives `stderr`, a `Readable` of every byte of stderr. The stream holds the bytes that came before the first read. The caller reads such a stream, so the package does not: a `'stream'` stdout has no `lines()` and takes no ready line, and a `'stream'` stderr has no `stderrTail()`, so the errors of its process hold no stderr. A stream that nobody reads makes the process wait at its write, as a pipe in a shell does.

To stop reading, destroy the stream. As in Node.js, `stdout.destroy()` closes the pipe, and so does a `break`, a `return` or a `throw` in a `for await` loop over the stream. The next write of the process then fails with EPIPE or ECONNRESET, or SIGPIPE ends the process, and `ended` gives the end of the process. This is not a stop: a process that ignores the failed write runs on. To leave a loop and let the process write on, loop over `stdout.iterator({ destroyOnReturn: false })` and then call `stdout.resume()`, which drops the bytes that nobody reads. A `pipeline` whose destination fails, a cancel of `Readable.toWeb(stdout)`, and a helper that ends early, such as `take` or `find`, destroy the stream too, so the process gets the write error; `pipe()` and a `readline` interface that is left or closed do not. All of this is the same for `stderr`.

A stop needs no reader. Once the program has exited and no member of the group can run on, the package reads on and keeps what it reads, so `stop()` gives the end, and the stream then gives every byte that the group wrote. It holds about 16 MiB of each stream that the caller has not read, which is more than a pipe holds, and, for a caller that used `read(n)`, up to the next power of two above its largest `n` on top.

Only a child that left the group and still writes can come to that limit:

- A caller that keeps up with the child gets every byte that comes until the child closes the output, or until the grace has passed, which begins once the program has exited and no member of the group can run on. Then the stop closes the output, and the stream ends as if the child had closed it: every byte of the group has come. The stop does not wait for an output that the caller has destroyed, also by leaving its loop: that pipe is closed.
- A caller that does not read, or that reads more slowly than the child writes, is cut at that limit. It gets the bytes held, in order, and then the stream fails with an `OutputCutError`. To get every byte held, read with a `for await` loop or a `'data'` listener. Only a frame that the cut left unfinished is dropped: a caller that waits for it with `read(n)` gets the error. What a caller gives back with `unshift()` after the last read is dropped too. Call `read()` until it gives null: one call for each `'readable'` can wait for ever, as with each Node.js stream. A `for await` loop, `text()` and a `pipeline` reject with it; the `pipeline` also destroys its destination, with what that has not written yet, and `Readable.toWeb` drops what it has in its own queue. A `'data'` listener gets `'error'` and no `'end'`, and with no `'error'` listener that ends this program, as for each Node.js stream. A stream that nobody reads never gives the error. The next write of the child fails, with EPIPE or ECONNRESET.

`stop()`, `ended` and the disposal give the end also when a stream was cut.

A process that ends by itself is not stopped: its `ended` settles when its output has closed, and a `'stream'` with more bytes than its buffers hold (about 100 KB on Linux) closes only when the caller reads it, destroys it or calls `stop()`, or `close()` of its `Coprocess`.

```ts
await using server = await new Command(
  'typescript-language-server',
  ['--stdio'],
  {
    env: process.env,
    clock: globalThis,
  },
).start({ stdout: 'stream' });
const reader = new StreamMessageReader(server.stdout);
const writer = new StreamMessageWriter(server.stdin);
```

## The end of a started process

A started process tells two moments, both with the same end ([ADR 0020](./docs/adr/0020-a-started-process-tells-its-exit-apart-from-the-end-of-its-output-and-a-stop-waits-for-the-outputs-at-most-its-grace.md)):

- `exited` settles when the program has exited. A child that still holds its output, or output that the caller has left unread, does not delay it. A host that must know at once that its helper is gone awaits it.
- `ended` settles when the program has exited and its outputs have closed. So the lines, the bytes and the stderr tail are complete: read them after it. A child that the program left behind can delay it for as long as the child lives. Output of about 16 MiB that no caller has taken delays it too, also after the child has ended. A stop ends both waits.

A pool or a supervisor awaits one of them; there is no property to read, because a read and an end can race ([coprocess ADR 0001](https://github.com/JanuaryLabs/zukhruf/blob/aeff1050/packages/coprocess/docs/adr/0001-the-exit-is-an-event-and-the-package-uses-execa.md), deleted with the package in #6155).

A started process ends when this program ends, also when this program is killed with SIGKILL ([ADR 0004](./docs/adr/0004-a-started-process-ends-with-its-parent-also-when-the-parent-is-killed.md)). On macOS and Linux, each process starts under a keeper in POSIX `sh`: the keeper starts a watcher, which stops the group when the pipe from this program closes, and then becomes the process, which leads the group. It costs about 5 ms at the start and 2 to 4 MB while the process runs. The keeper becomes the program, so `pid` is the pid of the program and `started.signal('SIGSTOP')` reaches it; `stop()` signals the whole group. After this program ends, the watcher waits the grace with the `sleep` that this program found on its own PATH, else the one on the process's PATH; with neither, it sends SIGKILL right after SIGTERM, and the start still goes ahead. A process that must outlive this program is not a started process of this package.

- On Windows there is no keeper and no process group. `run()` and `start()` find the program on the `PATH` of `env` and start it with execa. For a script with a shebang they find the interpreter that its first line names there too, and start that with the script as an argument. They do not read an option or a variable of `env` in that line, except `-S`, nor a quote, a backslash, a `$` or a `#` in an argument there, and reject with a `ProgramNotExecutableError`. For such a script, start its interpreter yourself. Node.js puts the program in a job object that ends with this program, so the program ends at once when this program is killed, with no grace. What the program started can live on, such as the program behind a `.cmd` file. This comes from the source of Node.js and execa, and was not run on Windows yet (backlog #6161, [ADR 0021](./docs/adr/0021-on-windows-a-run-and-a-start-share-one-start-with-no-keeper-and-a-stop-kills-the-process-tree-at-once.md)).
- A child of the process that leaves the group (`setsid`, `detached: true`) does not end with it.
- The watcher is in the group of the process but is not its child, so a process that waits for all its children does not wait for it. The watcher ignores every signal to the group that a process can ignore, so a process that handles a SIGHUP or a SIGUSR1 to its group and runs on still ends with this program. Two things end the watcher before the process, which then does not end with this program: a SIGKILL to the watcher itself, and on Linux a signal 32 or 33 to the group (with musl also 34), which no shell can ignore, because the C library keeps it for itself. The watcher ignores the other real-time signals of Linux, up to 64.
- With `ready`, a start resolves when the arguments of the program are in one process of the process list, the program. A start with no `ready` resolves before the keeper becomes the program, and for that moment `ps` can show them in the keeper and in the watcher too. For about a millisecond before the program runs, the process list also shows values of `env`: those of the variables that a shell or the linker reads, such as `PATH`, `TMOUT` and `LD_PRELOAD`, which are arguments of `/usr/bin/env` then. It shows no other value of `env`, also not that of a name that only looks like one of these, such as `LD_ACCESS_TOKEN`.
- While the group is frozen (SIGSTOP to the group), its watcher is frozen too, so when this program dies, or when the process alone is killed without `stop()`, the rest of the group stays frozen until something continues it. `stop()` and the disposal wake the group first and leave nothing.

## Let this program end while a process runs

A started process keeps this program running, as a child process of Node.js does. For a helper that is idle between requests, call `unref()`: this program then ends when its other work ends. `ref()` undoes it ([ADR 0018](./docs/adr/0018-unref-lets-this-program-end-while-a-started-process-runs-and-the-process-still-ends-with-it.md)). A `RefCount` of [@zukhruf/async](../async/README.md) keeps the program running only while a request is in flight:

```ts
import { RefCount } from '@zukhruf/async';

const helper = await new Command('/path/to/vision-worker', [], {
  env: process.env,
  clock: globalThis,
}).start();
const ocr = new Coprocess(helper);

helper.unref();
const work = new RefCount(helper);

async function read(path: string) {
  using _request = work.hold();
  return await ocr.request({ path });
}
```

- An unref'd process is not a daemon. It still ends when this program ends, in any way: SIGTERM to its group, and SIGKILL after the grace. The exit of this program does not wait for that. On Windows the program ends at once, and what it started can live on.
- `unref()` covers all that the process holds open here: the process, its pipes, the lifeline of the keeper and the IPC channel. A `Socket` that the caller gave as stdio stays the caller's.
- `stop()`, the disposal and an abort of `signal` work as before. They keep this program running until the process has ended.
- `exited`, `ended`, `lines()`, `next()` and the `receive` of a coprocess do not keep this program running after `unref()`. A top-level `await helper.ended` then ends the program with exit code 13. To wait, hold the process or call `ref()`.
- A write to stdin, or a message of `send()`, that the process does not read keeps this program running until the process reads it.
- A `NodeProcess` and a `Coprocess` have both methods on their `process`.

## Stop a started process

`stop()` sends SIGTERM to the process group, and then SIGCONT, so a frozen member gets the SIGTERM ([ADR 0014](./docs/adr/0014-a-stop-sends-sigcont-after-its-sigterm-so-a-frozen-member-ends-in-the-grace.md)). When the group is still alive after the grace, 5 seconds unless the caller gives `grace`, it sends SIGKILL to the group. When SIGTERM was enough, it resolves with the end once the program has exited and no member of the group is left. After a SIGKILL, it resolves with the end once the program has exited, and does not wait for the other members, which cannot run on ([ADR 0005](./docs/adr/0005-a-stop-sends-sigterm-to-the-process-group-and-sigkill-after-a-grace-of-5-seconds.md)). A member that has ended but that its parent has not reaped yet (a zombie) is still in the group. So a zombie that no parent reaps holds the stop until the grace, and a killed member can still be in the group when the stop resolves after a SIGKILL. An abort of `signal` is a stop, and so is the disposal (`await using`). `close()` of a `Coprocess` runs a stop once the program has exited.

A child that left the group can still hold an output then. The stop reads on for at most the grace once more, and closes each output that is still open. `lines()` and a `'stream'` give all that the group wrote, and then an ordinary end. When the package held about 16 MiB that the reader had not taken, they give what is held and then an `OutputCutError`: a `'stream'` still gives all that the group wrote, but `lines()` can lack the last of it, because the package reads a piped stdout on from the exit of the program, and a child in the group can fill the 16 MiB too. The IPC channel of a `NodeCommand` has the same limit: the messages that come until then arrive, and then the channel closes, so a `next()` that waits rejects with `ProcessEndedError`, as at each end. So a stop takes at most the grace until the SIGKILL, then the time until the exit of the program, which has no limit but which a SIGKILL brings at once, and then at most the grace for the outputs and the channel. The child lives on, and its next write fails with EPIPE or ECONNRESET. That is also so for the channel when the group ended in the middle of a message. One channel stays open: when this program sent a handle to the `child` of `admit` and no process has acknowledged it, the stop ends each wait for the channel, but Node.js closes it only when a process acknowledges the handle or the child closes its end. Until then the child can still send messages. An aborted `run()` gives no output, so it does not wait for one: it rejects once the program has exited and no member of the group can run on ([ADR 0020](./docs/adr/0020-a-started-process-tells-its-exit-apart-from-the-end-of-its-output-and-a-stop-waits-for-the-outputs-at-most-its-grace.md)).

`signal(name)` sends one signal to the program alone, not to its group, as SIGSTOP and SIGCONT need, or a SIGINT that a caller passes on. It gives `true` when it sent the signal, and `false` when the program has ended, so a pid that the system gave to another process gets nothing ([ADR 0012](./docs/adr/0012-signal-sends-a-signal-to-the-program-alone-and-gives-false-when-the-program-has-ended.md)). `signal(name, { to: 'group' })` sends it to each member of the group, as `systemctl kill --kill-whom=all` does, and gives `false` when no member is left ([ADR 0015](./docs/adr/0015-signal-can-reach-each-member-of-the-process-group.md)). Signal a group when its members run: a SIGSTOP that reaches a member still between its fork and its exec can be lost (probed on macOS).

On Windows, which has no process groups and no signal that a program can handle, these differ ([ADR 0021](./docs/adr/0021-on-windows-a-run-and-a-start-share-one-start-with-no-keeper-and-a-stop-kills-the-process-tree-at-once.md)):

- `stop()` kills the program and what it started at once, with `taskkill /T /F`, so the program cannot save its state. It waits for the exit of the program and then for the outputs, not for the end of taskkill. Expect the end `{ exitCode: 1 }`, not a signal.
- The grace is only the limit for the outputs and the IPC channel. When the program is still there at the grace, the package kills the program itself.
- What the program started is found through the program. Once the program has exited, a stop, a `signal` to the group and `close()` of a `Coprocess` do not reach it.
- `signal(name)` ends the program alone, whatever the name, and with `{ to: 'group' }` also what the program started. SIGWINCH, SIGSTOP and SIGCONT throw.
- `pid` is the pid of the program; for a `.cmd` file, that of the `cmd.exe` that runs it.

## Talk to a coprocess in JSON lines

`new Coprocess(process)` talks to a started process that reads one JSON value on each line of stdin and writes one on each line of stdout. `request(value)` sends a value and receives the next one. `send` and `receive` do each half. `close()` ends stdin, waits for the exit of the program, and then stops what the program left behind, as `stop()` does: a child in the group ends, and an output that a child outside the group holds closes after the grace. It resolves with the end of the program ([ADR 0007](./docs/adr/0007-json-lines-and-messages-are-views-of-a-started-process-and-only-a-node-process-has-messages.md)). A program that ignores the end of stdin runs on, and `close()` waits until the caller stops it. The process must have its stdin and stdout piped, the default of `start()`, and the type allows only such a process (a `PipedProcess`); its stderr can be any of the stderr options.

```ts
const worker = new Command('/path/to/vision-worker', [], {
  name: 'Vision worker',
  env: process.env,
  clock: globalThis,
});
await using ocr = new Coprocess(await worker.start());
const answer = await ocr.request({ path: '/tmp/receipt.png' });
```

A value must have a JSON text. For a value that `JSON.stringify` refuses, `send` throws its error at the call, such as the `TypeError` for a `bigint` or a cycle. For `undefined`, a function, a symbol, or an object whose `toJSON` gives `undefined`, `JSON.stringify` gives no text, and `send` throws a `TypeError`. For a value whose JSON text is longer than V8's longest string (about 512 MB), `send` throws a `RangeError`. `request` rejects with the same error. The process gets nothing, and the next `request` works. On Node 26, a host's own `JSON.stringify(value)` ends the process when the value holds one text of 256 MiB or more ([nodejs/node#66489](https://github.com/nodejs/node/issues/66489)); for such values, write `JSON.stringify(value, null)`, as `send` does. JSON changes some values with no error: `NaN` and `Infinity` become `null`, and a field that is `undefined` or a function is left out.

Each whole line that the program wrote comes first, also one written just before its exit. Once the program has exited and no line is left, a `receive` or `request` that waits, and each later one, rejects with one `ProcessEndedError`, also while a child of the program still holds stdout or stderr. It holds the end and the stderr tail read until the exit (empty when stderr is not piped). A line that such a child writes after the exit comes only when the package holds it before a `receive` asks for it. A child that writes on can feed each `receive`, so a loop that must end at the exit also awaits `coprocess.process.exited`. When a stop cut stdout at 16 MiB, one `receive` or `request` rejects with the `OutputCutError` first, after the values held, unless one has already rejected at the exit. `ended()` resolves when the program has exited and its outputs have closed, as `ended` of the started process, with a `ProcessEndedError` of its own that holds the whole stderr tail. To learn of the exit alone, await `coprocess.process.exited`. A `send` that the end cuts does not throw and does not crash this program. Its write fails with `EPIPE`, `ECONNRESET` or `ECANCELED`, and which one is a race, so read `ended()` for what happened. Another reader of `process.lines()` gets every line too, also those that a child writes after the exit. To stop the process, call `coprocess.process.stop()` or dispose of the coprocess: a `receive` that waits then rejects with the end of the stop. `coprocess.process` is the started process.

## Run JavaScript source in its own Node.js

`new NodeCommand(source, options)` says to run `source` as an ES module in a new Node.js, with an IPC channel back to this process. `options` are those of `Command` and `nodeOptions`, the Node.js flags before the source. `start()` gives a `NodeProcess`: `next(match, { signal })` resolves with the first message that `match` selects, sent before or after the call, a `type` or a function of the message, and `send(message)` sends one. Its `ready` also takes `{ message }`, and the `NodeProcess` then has `readyMessage`, the message that matched; after `ready: { line }` it has `readyLine`. `admit` gets the child before it can send. `run()` runs the source to its end, with the channel, and gives what `Command#run` gives. The name of the command is `argv[1]` of the source; without a `name`, it is the file of Node.js. Once the channel has closed, `send` throws `ERR_IPC_CHANNEL_CLOSED`.

When the program exits first, `next()` rejects with `ProcessEndedError`, after every message that the program sent, also while a child still holds stdout or stderr, except when no process has acknowledged a handle that this program sent: `next()` then waits until that child closes the output or a stop ends the wait. The error holds the end and the stderr tail read until the exit. A child gets the IPC channel only when the program hands it over in the `stdio` of the child. Such a child can still send messages after the exit, so `next()` then waits for them until the child closes the channel or a stop ends it ([ADR 0020](./docs/adr/0020-a-started-process-tells-its-exit-apart-from-the-end-of-its-output-and-a-stop-waits-for-the-outputs-at-most-its-grace.md)). A message that the end of the program cut is dropped. To learn of the exit alone, await `process.exited` of the `NodeProcess`.

```ts
const holder = new NodeCommand(
  `
  import { connect } from 'node:net';
  // ... take the lock, then:
  process.send({ type: 'held' });
  `,
  { name: 'holder', env: process.env, clock: globalThis },
);
await using held = await holder.start({
  ready: { message: 'held' },
  signal: t.signal,
});
```

Only a `NodeProcess` has messages, because only a Node.js child can use the channel. The messages go through the structured clone of Node.js (the `'advanced'` serialization of execa), so a `Date`, a `Map` or a field whose value is `undefined` arrives as it was sent.

## Errors

| Error                                 | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `StartError`                          | The family of the four below: the process could not start. `run()` and `start()` reject with one of them, so a process that never started never reads as exit code 0. Catch it when the reason does not matter. `cause` is the error underneath, with its `code`. Neither the message nor the cause holds the arguments or a value of `env`, except a folder of its `PATH` ([ADR 0017](./docs/adr/0017-starterror-is-a-family-and-the-leaf-says-whether-a-person-installs-the-program.md)).                                                                                                                                                                                    |
| `ProgramNotFoundError`                | No file is at the path, or the name is not on the `PATH` of `env`, or on Windows the interpreter that a script names is not there. Has `file`. Operational: the message names the file and what to do.                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `ProgramNotExecutableError`           | This user may not run the path: no execute permission, a folder, or a closed folder above it, and then no file need be there; or on Windows a script names an interpreter that is a script too, or its first line has a form that the package does not read. Has `path`. Operational.                                                                                                                                                                                                                                                                                                                                                                                          |
| `WorkingDirectoryError`               | The process cannot enter `cwd`: it does not exist, is not a folder or is closed to this user. Or `cwd` is relative or not given, and the folder of the calling program is gone. Has `cwd`. Comes before the two above, as a relative file is looked up from `cwd`.                                                                                                                                                                                                                                                                                                                                                                                                             |
| `SpawnRefusedError`                   | The system refused the start, such as `E2BIG` for arguments past its limit, `EAGAIN`, `ENOMEM` or `EMFILE`; the file is a link that it cannot follow, at the path or on the `PATH` of `env` when no entry has the program; or the file, an argument or `env` holds a null byte, a name in `env` is empty or holds `=`, the path of the file holds `=` and no `nice` is on the `PATH` to start it, or on Windows the file or an argument of a `.cmd` file holds a line break, and the message names the place, never the value.                                                                                                                                                 |
| `ProcessEndedError`                   | A started process ended before what its caller waited for: the ready line or message of a start (`before it was ready`), the message that `next()` waits for (`before it sent 'held'`), or the next line of a coprocess (`before it sent a line`), which `ended()` of the coprocess also gives, as a value. It has `end` and `stderr` (the stderr tail). Its message names the process, the end and the wait, never the command line, because arguments can hold prompts or secrets. The message holds the stderr tail as the process wrote it but without its final line end, because the host ends the line. `stderr` keeps that line end.                                   |
| `ExitError`                           | A run ended with an end that its caller does not accept. The caller makes it: `throw new ExitError(name, run)`. It has `end` and `stderr` (the stderr tail), and its message names the process and the end and holds the stderr tail, never the arguments. Operational: a host that prints the message prints the output of the command (see "Throw at an end that you do not accept").                                                                                                                                                                                                                                                                                        |
| `OutputCutError`                      | A stop cut a `'stream'` output or a piped stdout: the package held about 16 MiB of it that the caller had not taken (see "Read stdout or stderr as bytes" and `lines()` in "Start a process and wait until it is ready"). The stream gives it after the bytes held, less an unfinished frame, and `lines()` after the whole lines held, as does one `receive` or `request` of a coprocess; no other method rejects with it. It has `stream`, `'stdout'` or `'stderr'`, and `limit`, in bytes. Its message names the process and the stream, never the output. Operational: a person ends the process that writes on, or reads faster; a piped stdout can also lack a line end. |
| the reason of `signal`                | The signal aborted. The process is stopped first.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `TypeError`                           | `send` or `request` of a coprocess got a value that has no JSON text: `undefined`, a function, a symbol, or an object whose `toJSON` gives `undefined`. For a `bigint` or a cycle, it is the error of `JSON.stringify`. The process got nothing. Also `new Coprocess(process)` of an object that no `start()` gave, and `new Command('', …)`: an empty file is a mistake of the caller.                                                                                                                                                                                                                                                                                        |
| `RangeError`                          | `send` or `request` of a coprocess got a value whose JSON text is longer than V8's longest string (about 512 MB). The process got nothing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `<name> gave a line that is not JSON` | A coprocess wrote a line that `JSON.parse` refuses. Only the `receive` of that line fails, and its `cause` is the error of `JSON.parse`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

A non-zero exit code of a run is not an error.

On macOS and Linux, a script whose interpreter is missing starts and ends with 127, and a broken binary with 126: that is an end, not a `StartError`.

## What the package does not do

- **A shell.** It starts a file with arguments, never a command line through a shell, so no argument is read by a shell. zx's `$` is a shell language; this is not.
- **A process that outlives this program.** Start it detached with `node:child_process` and unref it there. `unref()` of a started process does not make one: that process ends with this program.
- **A pool of processes.** That is `@zukhruf/pool`, which keeps started processes.
- **Retries.** A caller that retries a run calls `run()` of its command again.
- **Later, on the map:** a ready wait for a listening port and for HTTP; a job object on Windows, so that what the program started ends with the parent too (backlog #6161); a pseudo-terminal; the resource usage of a run; a first stop signal other than SIGTERM.

## Who uses it

| Consumer                                                                                                                                                                  | How                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Record                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `@zukhruf/pool` workers                                                                                                                                                   | `Coprocess`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | backlog #6155                          |
| elt `VisionWorker` and `TranscriptionWorker`, and elt's `sqlite3` and race launchers                                                                                      | `Coprocess` over `Command#start`, `Command#run`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | backlog #6158                          |
| elt `ICloudFiles` of `@eltjs/source-local-directory`                                                                                                                      | `Command#run` of `/usr/bin/find`, which accepts exit code 1                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | backlog #7168                          |
| elt `readPlist`, `OSA`, `safeStorageKey`, `appRunning`, `openBrowser`, the archive and text formats, and the local transcription                                          | `Command#run`; `Command#start` with `stdout: 'stream'` for the bytes of `plutil` and the limits of `osascript`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | elt #8581                              |
| the tests of mutex, single-flight, election and rpc                                                                                                                       | `NodeCommand` and `signal()`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | backlog #6155                          |
| shipped code of git-hooks, nx (the test runner too), ssh, launchd, tcc, mteb, the tools                                                                                   | `Command#run`, `Command#start` with `'inherit'`, `ExitError`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | backlog #6155                          |
| the `sshd.ts` copies of docker, ssh and testing, and the tests of `@zukhruf/testing`                                                                                      | `Command#start` with a socket as stdio, `signal(name, { to: 'group' })`, `stop()`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | backlog #6155                          |
| the tests and e2e scripts of sdk-it                                                                                                                                       | `Command#run`, and `Command#start` with `stdout: 'stream'` for its three LSP tests                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | backlog #6156                          |
| `cli` and `started` of context-compiler, `run` of text2sql, `collectOutput` of deepagents                                                                                 | `Command#run`, `Command#start`, `NodeCommand#run`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | backlog #6157, #6159, #6160            |
| capricious `@capricious/stages`, `declarations` and `datasets`, `apps/scifact` and the tests of `@capricious/cli` and `@capricious/collections` (a devDependency of each) | `Command#run` of `git rev-parse` and `git cat-file` to read a run file at a past commit, and `ExitError` (`packages/stages/src/git.ts`, `operands.ts` of `@capricious/stages`, moved from the cli's `stages.ts` in capricious 3191bc0), of `git log`, `git rev-parse` and `git cat-file` to find the committed decision records (`confirmation-ledger.ts`, 5863e05), and of `git rev-parse` to read the commit of HEAD (`confirm-stage.ts`); `Command#run` of `git rev-parse` to refuse a revision that moves, and `ExitError` (`git.ts` and `comparison-loader.ts` of `@capricious/declarations`, 60bd889); `Command#run` of `hf download`, and `ExitError` when its exit code is not 0 (`apps/scifact/src/collections/scifact.ts`, aea8b64, and `packages/datasets/src/release/hf-download.ts`, 5b4d412), and of `hf upload` in the same way (`packages/datasets/src/release/hf-upload.ts`, b2fb846) and of `hf datasets info` (`packages/datasets/src/release/hf-dataset-info.ts`, d2548a9); `Command#run` of `mkfifo` to make a named pipe in a test (`packages/collections/src/mteb-layout-queries.test.ts`, 341362f) | #7685, #10121                          |
| semantic-layer server tests, the elt pipeline test and the plugin pack                                                                                                    | `Command#start` with `stdout` and `stderr` `'stream'` for the server child process (until semantic-layer f65f83d, 2026-12-23: its server tests now run the server's image on a compose stack), `Command#run` of `git describe` in `plugins/datahub/pack.ts`, `NodeCommand#run` in `packages/mcp/src/sdk-log.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | datahub #8758 (semantic-layer 873d5ad) |
| the npm package `tokenshare` (theagentlabdev/tokenshare) and its CLI's tests                                                                                              | `Coprocess` over `Command#start` to run the tunnel sidecar for `tokenshare lend` (`packages/cli/src/lend-tunnel.ts`, cf8d299); `Command#run` and `Command#start` with `ready: { line }` in the tests, to run the CLI as a member's machine would (`packages/cli/src/tokenshare.test.ts`, 4b60742)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | none                                   |
| agent-backlog `apps/cli`'s tests                                                                                                                                          | `Command#start` with `ready: { line }`, whose `readyLine` is the server's URL (`src/testing/started-server.ts`, agent-backlog 9b3eb25); `stop()`, whose `End.signal` proves the SIGTERM stop, and `stderrTail()` (`src/testing/remote-cli.ts`, 99bd5ee); for all eleven test files `Command#run` of the CLI and `git` with the test's `signal`, and `ExitError` (`src/testing/tested-cli.ts`, 987fc29)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | #10090                                 |
| the closed-pipe test of agent-backlog `apps/cli`                                                                                                                          | `Command#start` with `stdout: 'stream'`, whose `stdout.destroy()` closes the pipe as a reader that stops early does; `ended` for the exit code 141 of the CLI, and `stderrTail()` for its empty stderr (`src/cli/search.test.ts`, agent-backlog 3dbc01a)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | #10858                                 |
| agent-backlog `packages/readiness`                                                                                                                                        | `Command#run` of `git status` (`src/git-working-tree.ts`), and of `npm view` with `AbortSignal.timeout` as its `signal` (`src/npm-registry.ts`); `ExitError` when the exit code is not 0, for `npm view` only when npm prints no summary of its error (agent-backlog 4f8c775)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | #10090                                 |
| agent-backlog `apps/eval/search`                                                                                                                                          | `Command#run` of `hf download`, and `ExitError` when its exit code is not 0 (`src/hf-download.ts`, agent-backlog 4f8c775); `Command#start` of `claude` with `stdout: 'stream'` and a `signal`, held through a `RefCount` (`src/judges/claude-code-host.ts`, agent-backlog ccff32c)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | #10090                                 |
| the tests of agent-backlog `packages/datasets` and `apps/eval/dataset-builder`                                                                                            | `Command#run` of a dataset build (`src/frozen-releases.test.ts`), and of the command `capricious-datasets build` (`test/`), each in a process of its own (agent-backlog 4f8c775 and 139fd04)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | #10090                                 |
| `@zukhruf/powerd`'s `PowerHelper`                                                                                                                                         | `Coprocess` over `Command#start` with `ready: { line }` to run the helper `zukhruf-power-events` with an empty environment, `ProcessEndedError` and `End` for its `HelperExitError`, `StartError` passed through (`packages/macos/powerd/src/power-helper.ts`, `power-monitor.ts`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | context-compiler #9177                 |
| the test harness of an app that `@zukhruf/nx/node-app` generates                                                                                                          | `NodeCommand#start` with `ready: { line }` runs `src/server.ts` in a process of its own, and `readyLine` gives the port that it logs (`src/testing/server.ts` of the app, 27861a8b0)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | #9914                                  |
| `@zukhruf/compose-stack`                                                                                                                                                  | `Command#run` of each `docker compose` call, with the model as `input` and the `signal` of the start, and `ExitError` when a signal ends it (`src/compose-cli.ts`, b134e42f8)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | #6585                                  |
| the tests of agent-plugin `tools/claude-pool`, `apps/coding/skills/update-docs` and `apps/personal/cli/explore-agents-md`                                                 | `Command#run` of the program or a script in a Node.js process of its own (`pool.test.ts`, `token-store.test.ts`, 0041688; `scripts/test/update-docs.test.ts`, cac1d25), and `ExitError` when a signal ends one of claude-pool; `Command#start` with `ready: { line }`, whose `readyLine` ends with the server's URL (`testing/serving.ts`, f682bd6)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | #10007                                 |

## The same concepts in other systems

| Concept                                 | Other systems                                                                                                                                                                      |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A run and its end as a value            | .NET 11 `Process.RunAndCaptureTextAsync` and `ProcessExitStatus`, Python `subprocess.run` and `CompletedProcess`, Go `Cmd.Output`, Deno `Command.output()`, Rust `Command::output` |
| A started process                       | .NET `Process.Start`, Python `Popen`, Go `Cmd.Start`, Deno `Command.spawn()`, Rust `Command::spawn`                                                                                |
| The step from SIGTERM to SIGKILL        | Go `Cmd.Cancel` and `WaitDelay`, CliWrap's graceful and forceful tokens, execa `forceKillAfterDelay`, Kubernetes `terminationGracePeriodSeconds`, systemd `TimeoutStopSec`         |
| The end with the parent                 | .NET 11 `ProcessStartInfo.KillOnParentExit` (Windows, Linux), Go `SysProcAttr.Pdeathsig` (Linux)                                                                                   |
| A process that does not hold its parent | Node.js, Deno and Bun: `ref()` and `unref()` of the child process                                                                                                                  |
| Ready                                   | Testcontainers `waitingFor` (log message, listening port, HTTP, health check)                                                                                                      |
| A disposal that stops                   | Deno `ChildProcess[Symbol.asyncDispose]`, tokio `kill_on_drop`                                                                                                                     |
| A coprocess                             | bash `coproc`, ksh `\|&`                                                                                                                                                           |

## Why not a package of npm

The probes of 2026-11-27 are in [ADR 0008](./docs/adr/0008-execa-starts-the-process-and-keeps-its-output-and-the-package-stops-it-and-reads-its-lines-and-messages.md). No candidate (execa 10.2.1, nano-spawn 3.0.0, tinyexec 1.4.0, zx 8.8.5) ends a child with its parent at a SIGKILL on macOS or Linux, and none has a disposal. This package uses execa for the start, and for the tree kill of a stop on Windows.

## API

```ts
import type { ChildProcess } from 'node:child_process';
import type { Socket } from 'node:net';
import type { Readable, Writable } from 'node:stream';

import type { Clock } from '@zukhruf/async';

/** The whole environment of the process. A value of undefined is left out. */
export type Environment = Readonly<Record<string, string | undefined>>;

/** How a process ended: an exit code, or the signal that ended it. */
export type End =
  | { readonly exitCode: number; readonly signal?: undefined }
  | { readonly signal: NodeJS.Signals; readonly exitCode?: undefined };

export interface Output {
  readonly stdout: string;
  readonly stderr: string;
  /**
   * All of stdout and of stderr, as this program read them: each in the order
   * written, and the order between the two is not kept (ADR 0019).
   */
  readonly output: string;
}

export type Completed = End & Output;

export interface CommandOptions {
  /** The whole environment of the process. */
  readonly env: Environment;
  /** Runs the grace (root ADR 0004). An app gives globalThis. */
  readonly clock: Clock;
  readonly cwd?: string;
  /**
   * Milliseconds from SIGTERM to SIGKILL, and the most that a stop then waits for the outputs and the IPC
   * channel of a NodeCommand that a process outside the group holds open. On Windows, where a stop kills at
   * once, only the second. Default 5000.
   */
  readonly grace?: number;
  /** Names the process in each error. Default: the file. */
  readonly name?: string;
}

export interface RunOptions {
  /** Written to stdin, and then stdin ends. */
  readonly input?: string | Uint8Array;
  /** An abort stops the process and rejects with the reason. */
  readonly signal?: AbortSignal;
}

interface Starting {
  readonly signal?: AbortSignal;
}

export type StdinOption = 'pipe' | 'ignore' | Socket;
/** 'pipe' gives lines, 'stream' the bytes; 'inherit' writes to the stdout of this program. */
export type StdoutOption = 'pipe' | 'stream' | 'ignore' | 'inherit' | Socket;
/** 'pipe' keeps a tail, 'stream' gives the bytes; 'inherit' writes to the stderr of this program. */
export type StderrOption = 'pipe' | 'stream' | 'ignore' | 'inherit';

/** Each stdio option types the process that start() gives. The default is 'pipe' for each. */
export interface StartOptions<
  In extends StdinOption = 'pipe',
  Out extends StdoutOption = 'pipe',
  Err extends StderrOption = 'pipe',
> extends Starting {
  readonly stdin?: In;
  readonly stdout?: Out;
  readonly stderr?: Err;
  /** Only with stdout 'pipe'. */
  readonly ready?: [Out] extends ['pipe']
    ? { readonly line: string | RegExp }
    : never;
}

/** What to run. It starts nothing until run() or start(). */
export class Command {
  constructor(file: string, args: readonly string[], options: CommandOptions);
  readonly file: string;
  readonly args: readonly string[];
  run(options?: RunOptions): Promise<Completed>;
  start<In extends StdinOption = 'pipe', Err extends StderrOption = 'pipe'>(
    options: StartOptions<In, 'pipe', Err> & {
      readonly ready: { readonly line: string | RegExp };
    },
  ): Promise<Process<In, 'pipe', Err> & ReadyLine>;
  start<
    In extends StdinOption = 'pipe',
    Out extends StdoutOption = 'pipe',
    Err extends StderrOption = 'pipe',
  >(options?: StartOptions<In, Out, Err>): Promise<Process<In, Out, Err>>;
}

/** What a start with ready: { line } waited for. */
interface ReadyLine {
  /** The whole line that matched. */
  readonly readyLine: string;
}

/** What every started process has, whatever its stdio. */
interface StartedBase extends AsyncDisposable {
  readonly name: string;
  /** The pid of the program, which leads its process group. On Windows, for a .cmd file, that of its cmd.exe. */
  readonly pid: number;
  /** Settles with the end when the program has exited, whatever still holds its output. */
  readonly exited: Promise<End>;
  /** Settles once, with the end, when the program has exited and its outputs have closed. */
  readonly ended: Promise<End>;
  /**
   * Sends name to the program, or with to: 'group' to each member. False when none is left. On Windows it
   * ends the program, or the program and what it started, whatever the name; SIGWINCH, SIGSTOP and SIGCONT throw.
   */
  signal(name: NodeJS.Signals, options?: SignalOptions): boolean;
  /**
   * SIGTERM and SIGCONT to the group, SIGKILL to the group after the grace. Once the program has exited and no
   * member of the group can run on, closes the outputs and the IPC channel at most a grace later, and only
   * ends the wait for a channel with a handle that no process has acknowledged. On Windows it kills the
   * program and what it started at once. Keeps this program running until the end.
   */
  stop(): Promise<End>;
  /** Undoes unref(). A new process is ref'd. */
  ref(): void;
  /** Lets this program end while the process runs. The process then ends with it. */
  unref(): void;
}

/**
 * A started process with only the members that its options give. Process
 * alone is any started process; the default start gives Process<'pipe', 'pipe', 'pipe'>.
 */
export type Process<
  In extends StdinOption = StdinOption,
  Out extends StdoutOption = StdoutOption,
  Err extends StderrOption = StderrOption,
> = StartedBase &
  ([In] extends ['pipe'] ? { readonly stdin: Writable } : unknown) &
  ([Out] extends ['pipe']
    ? { lines(): AsyncIterable<string> }
    : [Out] extends ['stream']
      ? { readonly stdout: Readable }
      : unknown) &
  ([Err] extends ['pipe']
    ? { stderrTail(): string }
    : [Err] extends ['stream']
      ? { readonly stderr: Readable }
      : unknown);

export interface SignalOptions {
  /** The program, the default, or each member of its group. */
  readonly to?: 'program' | 'group';
}

/** A started process with its stdin and stdout piped, whatever its stderr. */
export type PipedProcess =
  | Process<'pipe', 'pipe', 'pipe'>
  | Process<'pipe', 'pipe', 'stream' | 'ignore' | 'inherit'>;

export interface Message {
  readonly type: string;
  readonly [field: string]: unknown;
}

/** A type, or a function that selects a message. */
export type MessageMatch = string | ((message: Message) => boolean);

export interface NodeCommandOptions extends CommandOptions {
  /** Node.js flags before the source. */
  readonly nodeOptions?: readonly string[];
}

export interface NodeStartOptions extends Starting {
  readonly stderr?: 'pipe' | 'ignore' | 'inherit';
  /** Gets the child before it can send, for example to join it to a coordinator. */
  readonly admit?: (child: ChildProcess) => void;
  readonly ready?:
    { readonly line: string | RegExp } | { readonly message: MessageMatch };
}

/** JavaScript source to run as a module in its own Node.js, with an IPC channel. */
export class NodeCommand {
  constructor(source: string, options: NodeCommandOptions);
  run(options?: RunOptions): Promise<Completed>;
  start(
    options: NodeStartOptions & {
      readonly ready: { readonly line: string | RegExp };
    },
  ): Promise<NodeProcess & ReadyLine>;
  start(
    options: NodeStartOptions & {
      readonly ready: { readonly message: MessageMatch };
    },
  ): Promise<NodeProcess & ReadyMessage>;
  start(options?: NodeStartOptions): Promise<NodeProcess>;
}

/** What a start with ready: { message } waited for. */
interface ReadyMessage {
  /** The message that matched. */
  readonly readyMessage: Message;
}

export interface NodeProcess extends AsyncDisposable {
  /** With stderr not piped, its stderrTail() is ''. */
  readonly process: Process<'pipe', 'pipe', 'pipe'>;
  /** Each message so far, in order. */
  readonly messages: readonly Message[];
  send(message: Message): void;
  next(
    match: MessageMatch,
    options: { readonly signal: AbortSignal },
  ): Promise<Message>;
  [Symbol.asyncDispose](): Promise<void>;
}

/** The JSON-lines view of a started process. */
export class Coprocess implements AsyncDisposable {
  constructor(process: PipedProcess);
  readonly process: PipedProcess;
  send(value: unknown): void;
  receive(): Promise<unknown>;
  request(value: unknown): Promise<unknown>;
  /** Resolves once the program has exited and its outputs have closed, with the end and the whole stderr tail. */
  ended(): Promise<ProcessEndedError>;
  /** Ends stdin, waits for the exit, stops what is left of the group, and resolves with the end of the program. */
  close(): Promise<End>;
  [Symbol.asyncDispose](): Promise<void>;
}

/** The process could not start. A family: only a leaf is thrown. */
export abstract class StartError extends Error {
  abstract readonly name:
    | 'ProgramNotFoundError'
    | 'ProgramNotExecutableError'
    | 'WorkingDirectoryError'
    | 'SpawnRefusedError';
}

/** Operational. */
export class ProgramNotFoundError extends StartError {
  /** The file of the command, as the caller gave it. */
  readonly file: string;
}

/** Operational. */
export class ProgramNotExecutableError extends StartError {
  /**
   * The absolute path that this user may not run, that is a script too, or
   * whose first line has a form that the package does not read.
   */
  readonly path: string;
}

export class WorkingDirectoryError extends StartError {
  /**
   * The absolute folder. When `process.cwd()` throws, because the folder of the
   * calling program is deleted and Node has not kept its path, no absolute one
   * is known: the `cwd` as the caller gave it, `.` for none.
   */
  readonly cwd: string;
}

export class SpawnRefusedError extends StartError {}

export class ProcessEndedError extends Error {
  readonly end: End;
  /** The stderr tail. */
  readonly stderr: string;
}

/** A run ended with an end that its caller does not accept; the caller throws it. Operational: its message holds the stderr tail. */
export class ExitError extends Error {
  readonly name: 'ExitError';
  /** A run gives its stderr; a start whose stderr was not piped gives only its end. */
  constructor(process: string, ended: End & { readonly stderr?: string });
  readonly end: End;
  /** The stderr tail. */
  readonly stderr: string;
}

/** A stop cut a 'stream' output or a piped stdout. The stream, or lines(), gives it when its reader has taken what is held. Operational. */
export class OutputCutError extends Error {
  readonly name: 'OutputCutError';
  constructor(process: string, stream: 'stdout' | 'stderr', limit: number);
  readonly stream: 'stdout' | 'stderr';
  /**
   * The limit, give or take a chunk, on the bytes of one output that this program holds and that its reader
   * has not taken: for a piped stdout from the exit of the program on, for a 'stream' once a stop has ended the group.
   */
  readonly limit: number;
}
```

## Documentation

- The glossary: [CONTEXT.md](./CONTEXT.md).
- The decisions: [docs/adr](./docs/adr).
