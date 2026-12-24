# Recipe: Say how a background job ended

**Use case.** A program installs a job with `KeepAlive`, and launchd starts it again after each end. The job crashes, and the page of the program must say how: with an error code, by a signal, or ended by macOS. A page that knows only "it runs" shows a healthy job while the job crashes in a loop.

**What you need.** A Mac, `@zukhruf/launchd`, and `@zukhruf/shutdown` for the cleanup after Ctrl-C.

## The steps

1. Let each run of the job tell the program that it started.
2. Read `service.state()` at that moment. launchd keeps the last exit of the run before while the new run is alive.
3. Switch on `lastExit.kind`, with a sentence for each kind.

## The program

The program installs a job that ends in a different way on each run. Each run connects to a socket of the program, so the program waits for a push and does not poll. Then the program reads the state, and sends the run the shell command that ends it.

```ts title="say-how-it-ended.ts"
import { on, once } from 'node:events';
import { mkdtempDisposable } from 'node:fs/promises';
import { type Socket, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type LastExit, Launchd } from '@zukhruf/launchd';
import { Shutdown } from '@zukhruf/shutdown';

function sentence(lastExit: LastExit): string {
  switch (lastExit.kind) {
    case 'never exited':
      return 'this is its first run';
    case 'code':
      return `the run before exited with code ${lastExit.code}`;
    case 'signal':
      return `signal ${lastExit.signal} ended the run before`;
    case 'system':
      return `macOS ended the run before: ${lastExit.reason}`;
    case 'unknown':
      return 'launchd does not say how the run before ended';
  }
}

using shutdown = new Shutdown();
const { signal } = shutdown;
await using folder = await mkdtempDisposable(join(tmpdir(), 'last-exit-'));
const path = join(folder.path, 'job.sock');
await using server = createServer().listen(path);
await once(server, 'listening');

// launchd starts the first run during the install, so listen before it.
const runs = on(server, 'connection', { signal });

const launchd = Launchd.agents({ clock: globalThis });
const service = launchd.service('com.example.last-exit');
try {
  // The stand-in for a job that crashes: each run connects to this program,
  // and runs the shell command that it gets.
  await launchd.install(
    {
      Label: service.label,
      ProgramArguments: [
        '/bin/sh',
        '-c',
        `eval "$(/usr/bin/nc -dU '${path}')"`,
      ],
      KeepAlive: true,
      ThrottleInterval: 1,
    },
    { signal },
  );
  for (const end of ['exit 3', 'kill -KILL $$', 'exit 0', 'exec sleep 600']) {
    const [run] = (await runs.next()).value as [Socket];
    const state = await service.state({ signal });
    if (state.state === 'not loaded') throw new Error('the job is gone');
    console.log(`${state.state}: ${sentence(state.lastExit)}`);
    run.end(`${end}\n`);
  }
} finally {
  // Without the signal: the uninstall must also run after Ctrl-C.
  await service.uninstall();
}
console.log((await service.state()).state);
```

Output on a Mac with macOS 27.2.1:

```
running: this is its first run
running: the run before exited with code 3
running: signal 9 ended the run before
running: the run before exited with code 0
not loaded
```

## Why it works

- **launchd keeps the last exit, not the job.** A process that SIGKILL ends cannot record its own end. launchd is its parent, so launchd knows.
- **Each end has its own kind.** `never exited` is not a crash, and code 0 is not a crash. A signal and an end by macOS have no exit code, so they have kinds of their own ([ADR 0009](../adr/0009-the-state-says-how-the-last-run-ended-from-the-one-line-that-print-has-for-it.md)).
- **The program listens before the install.** `KeepAlive` starts the first run during `install()`. `on()` keeps each connection until the loop takes it, so an early run is not lost.
- **Ctrl-C also removes the job.** Without a listener, SIGINT ends Node.js at once and skips the `finally`. `Shutdown` aborts the signal instead, the wait throws, and the `finally` uninstalls the job.

## Things to know

- **The program shows no `system` end.** macOS ends a process this way when it takes memory back, or when the signature of the program is broken. [Read the state](../../README.md#read-the-state) lists the reasons.
- **A signal can be a requested stop.** `kickstart({ kill: true })` and `kill('SIGTERM')` also give the kind `signal`.
- **launchd keeps one last exit, with no time and no history.** A program that says "crashing since 11:00" records the starts itself.
- **A program that cannot start never connects.** Only a read of `state()` shows its last exit. The kind depends on the cause: `code` with 78 for a file that is missing or not executable, and `system` for a missing library, a broken signature or no signature. Thus a check for code 78 alone does not find each program that cannot start.
