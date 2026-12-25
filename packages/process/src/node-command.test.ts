import assert from 'node:assert/strict';
import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createClock } from '@sinonjs/fake-timers';

import { poll, untilAborted } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import {
  Command,
  type Message,
  type MessageMatch,
  NodeCommand,
  type NodeCommandOptions,
  ProcessEndedError,
} from './index.ts';
import { CountedClock } from './testing/counted-clock.ts';
import {
  Processes,
  blockUntilExitWaits,
  groupExists,
  groupOf,
  killGroup,
  pidIn,
  pidsIn,
  pidsOf,
  programPath,
  running,
} from './testing/processes.ts';

const index = import.meta.resolve('./index.ts');
const sleep = await programPath('sleep');

const node = (source: string, options: Partial<NodeCommandOptions> = {}) =>
  new NodeCommand(source, {
    clock: globalThis,
    env: {},
    name: 'the helper',
    ...options,
  });

/**
 * Starts a child outside the group of a program, with the IPC channel of the
 * program as its fd 3, and writes both pids to the file.
 */
const handOver = (pids: string, [file, ...args]: readonly string[]) =>
  `const child = spawn(${JSON.stringify(file)}, ${JSON.stringify(args)}, {
     detached: true,
     stdio: ['ignore', 'ignore', 'ignore', 4],
     env: { NODE_CHANNEL_FD: '3', NODE_CHANNEL_SERIALIZATION_MODE: 'advanced' },
   });
   writeFileSync(${JSON.stringify(pids)}, process.pid + '\\n' + child.pid + '\\n');`;

/**
 * Sends two messages and a part of a third, larger than the socket holds. The
 * holder then gets the channel, and SIGKILL ends the program before its event
 * loop can send the rest.
 */
const killedInAMessage = (pids: string, holder: readonly string[]) =>
  `import { spawn } from 'node:child_process';
   import { writeFileSync } from 'node:fs';
   process.send({ type: 'first' });
   process.send({ type: 'second' });
   process.send({ type: 'cut', pad: 'x'.repeat(8 << 20) });
   ${handOver(pids, holder)}
   process.kill(process.pid, 'SIGKILL');`;

/** Never reads the channel, so it acknowledges no handle. */
const deaf = (pids: string, holder: readonly string[]) =>
  `import { spawn } from 'node:child_process';
   import { writeFileSync } from 'node:fs';
   ${handOver(pids, holder)}
   process.send({ type: 'up' });
   Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);`;

const sleeps = () => [sleep, '60'];

/** A Node.js that uses the channel only once the file `<pids>.go` is there. */
const onceToldTo = (body: (pids: string) => string) => (pids: string) => [
  process.execPath,
  '-e',
  `const { existsSync, writeFileSync } = require('node:fs');
   while (!existsSync(${JSON.stringify(`${pids}.go`)}))
     Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
   ${body(pids)}`,
];

/** Sends more than the cut message lacks, and writes how that went to `<pids>.sent`. */
const sends = onceToldTo(
  (pids) =>
    `process.send({ type: 'late', pad: 'y'.repeat(8 << 20) }, (error) => {
       writeFileSync(${JSON.stringify(`${pids}.sent`)}, error ? 'failed' : 'sent');
       process.exit();
     });`,
);

/** Reads the channel, which acknowledges the handle, and ends when it closes. */
const acknowledges = onceToldTo(
  () =>
    `process.once('disconnect', () => process.exit());
     setInterval(() => {}, 1000);`,
);

/** A type and a function that select the message 'held', and the wait that each names. */
const HELD = [
  ["the type 'held'", 'held', "before it sent 'held'"],
  [
    'a function',
    (message: Message) => message.type === 'held',
    'before it sent a selected message',
  ],
] as const satisfies readonly (readonly [string, MessageMatch, string])[];

void test.each(HELD, ([name, match, before]) =>
  test(`next(${name}) that waits rejects with ProcessEndedError when the process ends first, with the end and the stderr tail, never the source`, async (t) => {
    // Arrange
    await using started = await node(
      `const token = 'secret'; process.send({ type: 'waiting' });
       process.once('message', () => { process.stderr.write('no lock'); process.exit(3); });`,
    ).start();
    const next = started.next(match, { signal: t.signal });

    // Act
    started.send({ type: 'go' });

    // Assert
    await assert.rejects(next, (error) => {
      assert.ok(error instanceof ProcessEndedError);
      assert.deepEqual(error.end, { exitCode: 3 });
      assert.equal(error.stderr, 'no lock');
      assert.equal(
        error.message,
        `the helper ended (exit code 3) ${before}: no lock`,
      );
      return true;
    });
  }),
);

void test.each(HELD, ([name, match, before]) =>
  test(`next(${name}) called after the end rejects with ProcessEndedError`, async (t) => {
    // Arrange
    await using started = await node(
      "process.send({ type: 'other' }); process.exitCode = 5;",
    ).start();
    await started.process.ended;

    // Act
    const next = started.next(match, { signal: t.signal });

    // Assert
    await assert.rejects(next, (error) => {
      assert.ok(error instanceof ProcessEndedError);
      assert.equal(error.message, `the helper ended (exit code 5) ${before}`);
      return true;
    });
  }),
);

test('a message sent before the end resolves a next called after the end', async (t) => {
  // Arrange
  await using started = await node(
    "process.send({ type: 'held', by: 7 }); process.exitCode = 0;",
  ).start();
  await started.process.ended;

  // Act
  const message = await started.next('held', { signal: t.signal });

  // Assert
  assert.deepEqual(message, { type: 'held', by: 7 });
});

test('a message sent just before the end resolves a next that already waits', async (t) => {
  // Arrange
  await using started = await node(
    "process.send({ type: 'waiting' }); process.once('message', () => process.send({ type: 'held' }, () => process.exit(0)));",
  ).start();
  await started.next('waiting', { signal: t.signal });
  const next = started.next('held', { signal: t.signal });

  // Act
  started.send({ type: 'go' });

  // Assert
  assert.deepEqual(await next, { type: 'held' });
});

test('every message that the process sent is in messages when ended settles', async () => {
  // Arrange
  await using started = await node(
    "for (let i = 0; i < 200; i++) process.send({ type: 'tick', i });",
  ).start();

  // Act
  await started.process.ended;

  // Assert
  assert.deepEqual(
    started.messages.map((message) => message['i']),
    Array.from({ length: 200 }, (_, i) => i),
  );
});

void test.each(
  [
    { output: 'stdout', stdio: ['ignore', 'inherit', 'ignore'] },
    { output: 'stderr', stdio: ['ignore', 'ignore', 'inherit'] },
  ],
  ({ output, stdio }) =>
    test(`a next that waits sees every message and then rejects at the exit of the program, as does a later one, while a child still holds ${output}`, async (t) => {
      // Arrange: the child ends after 60 s, so a wait that lasts until the
      // outputs close ends too, and fails its assertion.
      await using started = await node(
        `import { spawn } from 'node:child_process';
         spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: ${JSON.stringify(stdio)} });
         process.once('message', () => {
           process.stderr.write('the cause');
           for (let n = 1; n < 200; n++) process.send({ type: 'tick', n });
           process.send({ type: 'tick', n: 200 }, () => process.exit(3));
         });`,
      ).start();
      let closed = false;
      void started.process.ended.then(() => {
        closed = true;
      });
      const seen: unknown[] = [];
      const waiting = started
        .next(
          (message) => {
            seen.push(message['n']);
            return false;
          },
          { signal: t.signal },
        )
        .catch((error: unknown) => error);

      // Act
      started.send({ type: 'go' });
      const errors = [
        await waiting,
        await started
          .next('never', { signal: t.signal })
          .catch((error: unknown) => error),
      ];

      // Assert
      assert.equal(closed, false);
      assert.deepEqual(
        seen,
        Array.from({ length: 200 }, (_, position) => position + 1),
      );
      for (const error of errors) {
        assert.ok(error instanceof ProcessEndedError);
        assert.deepEqual(error.end, { exitCode: 3 });
        assert.equal(error.stderr, 'the cause');
      }
    }),
);

test('a program whose exit is found together with that of another one, while this program is busy, loses none of its messages, while a child holds stdout', async (t) => {
  // Arrange: this program blocks until the exit of the first one waits. So one
  // poll gives its messages and its exit, in this order. At its last message it
  // blocks until the exit of the second one waits too. Node.js then finds both
  // exits, and that poll gave no message of the second one.
  const sends = node(
    `import { spawn } from 'node:child_process';
     spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: ['ignore', 'inherit', 'ignore'] });
     process.once('message', () => {
       process.send({ type: 'held' });
       process.send({ type: 'last' }, () => process.exit(3));
     });
     process.send({ type: 'up' });`,
  );
  await using first = await sends.start({ ready: { message: 'up' } });
  await using second = await sends.start({ ready: { message: 'up' } });
  setTimeout(() => {
    first.send({ type: 'go' });
    blockUntilExitWaits(first.process.pid);
  }, 1);
  await first.next('last', { signal: t.signal });
  second.send({ type: 'go' });
  blockUntilExitWaits(second.process.pid);
  const seen: string[] = [];

  // Act
  const error = await second
    .next(
      (message) => {
        seen.push(message.type);
        return false;
      },
      { signal: t.signal },
    )
    .catch((reason: unknown) => reason);

  // Assert
  assert.deepEqual(seen, ['up', 'held', 'last']);
  assert.ok(error instanceof ProcessEndedError);
  assert.deepEqual(error.end, { exitCode: 3 });
});

test('a next of a program that closed its channel rejects with what the program wrote to stderr just before its exit, also when the exit is found before that is read', async (t) => {
  // Arrange: as in the test above, no poll before the exit of the second one is
  // found gave its stderr.
  await using first = await node(
    "process.once('message', () => process.send({ type: 'last' }, () => process.exit()));",
  ).start();
  const disconnects: Promise<unknown>[] = [];
  await using second = await node(
    `process.stdin.once('data', () => process.stderr.write('the cause', () => process.exit(3)));
     process.disconnect();`,
  ).start({
    admit: (child) => {
      disconnects.push(once(child, 'disconnect'));
    },
  });
  await Promise.all(disconnects);
  const next = second
    .next('held', { signal: t.signal })
    .catch((reason: unknown) => reason);
  setTimeout(() => {
    first.send({ type: 'go' });
    blockUntilExitWaits(first.process.pid);
  }, 1);
  await first.next('last', { signal: t.signal });

  // Act
  second.process.stdin.write('exit\n');
  blockUntilExitWaits(second.process.pid);
  const error = await next;

  // Assert
  assert.ok(error instanceof ProcessEndedError);
  assert.deepEqual(error.end, { exitCode: 3 });
  assert.equal(error.stderr, 'the cause');
});

test('next with a signal that is already aborted rejects with its reason at once, also when the message is there', async (t) => {
  // Arrange
  await using started = await node(
    "process.send({ type: 'held' }); setInterval(() => {}, 1000);",
  ).start();
  await started.next('held', { signal: t.signal });
  const reason = new Error('gave up');

  // Act
  const next = started.next('held', { signal: AbortSignal.abort(reason) });

  // Assert
  await assert.rejects(next, (error) => error === reason);
});

test('an abort during next rejects with its reason', async (t) => {
  // Arrange
  await using started = await node(
    "process.once('message', () => process.send({ type: 'held' })); setInterval(() => {}, 1000);",
  ).start();
  const controller = new AbortController();
  const reason = new Error('gave up');
  const settled: string[] = [];
  const next = started.next('held', { signal: controller.signal }).then(
    () => settled.push('resolved'),
    (error: unknown) => settled.push(error === reason ? 'reason' : 'other'),
  );

  // Act
  controller.abort(reason);
  await next;
  started.send({ type: 'go' });
  await started.next('held', { signal: t.signal });

  // Assert
  assert.deepEqual(settled, ['reason']);
});

test('a next that waits on the end of a live process that closed its channel rejects with the reason of an abort', async (t) => {
  // Arrange
  await using started = await node(
    "process.send({ type: 'other' }); process.disconnect(); setInterval(() => {}, 1000);",
  ).start({ ready: { message: 'other' } });
  const controller = new AbortController();
  const reason = new Error('gave up');
  const next = started.next('held', { signal: controller.signal });
  await poll(
    async () => {
      try {
        started.send({ type: 'probe' });
        return undefined;
      } catch (error) {
        if (Reflect.get(Object(error), 'code') !== 'ERR_IPC_CHANNEL_CLOSED')
          throw error;
        return true;
      }
    },
    { interval: 10, clock: globalThis, signal: t.signal },
  );

  // Act
  controller.abort(reason);

  // Assert
  await assert.rejects(next, (error) => error === reason);
});

test('next resolves with a message sent before the call and with one sent after it', async (t) => {
  // Arrange
  await using started = await node(
    "process.send({ type: 'first' }); process.once('message', () => process.send({ type: 'second' })); setInterval(() => {}, 1000);",
  ).start();
  await poll(async () => (started.messages.length > 0 ? true : undefined), {
    interval: 10,
    clock: globalThis,
    signal: t.signal,
  });
  const first = await started.next('first', { signal: t.signal });
  const second = started.next('second', { signal: t.signal });

  // Act
  started.send({ type: 'go' });

  // Assert
  assert.deepEqual(
    [first, await second],
    [{ type: 'first' }, { type: 'second' }],
  );
});

test('a function of next sees each message once, in the order sent, so it can count to the third tick', async (t) => {
  // Arrange
  await using started = await node(
    "process.send({ type: 'tick', n: 1 }); process.send({ type: 'tick', n: 2 }); setTimeout(() => { for (let n = 3; n <= 5; n++) process.send({ type: 'tick', n }); }, 100); setInterval(() => {}, 1000);",
  ).start();
  await started.next((message) => message['n'] === 2, { signal: t.signal });
  const seen: unknown[] = [];

  // Act
  const third = await started.next(
    (message) => {
      seen.push(message['n']);
      return seen.length === 3;
    },
    { signal: t.signal },
  );

  // Assert
  assert.deepEqual([seen, third], [[1, 2, 3], { type: 'tick', n: 3 }]);
});

test('messages holds each message so far, in order; a value with no string type is not kept and never selected', async (t) => {
  // Arrange
  await using started = await node(
    `process.send({ type: 'a' }); process.send('raw'); process.send({ type: 3 }); process.send({ kind: 'x' }); process.send(null);
     process.send({ type: 'b' }); setInterval(() => {}, 1000);`,
  ).start();

  // Act
  const seen: unknown[] = [];
  await started.next(
    (message) => {
      seen.push(message);
      return message.type === 'b';
    },
    { signal: t.signal },
  );

  // Assert
  assert.deepEqual(
    [started.messages, seen],
    [
      [{ type: 'a' }, { type: 'b' }],
      [{ type: 'a' }, { type: 'b' }],
    ],
  );
});

test('start({ ready: { message } }) resolves at the first selected message, which stays in messages for a later next', async (t) => {
  // Act
  await using started = await node(
    "setTimeout(() => process.send({ type: 'held', by: 1 }), 200); setInterval(() => {}, 1000);",
  ).start({ ready: { message: 'held' } });

  // Assert
  const messages = [...started.messages];
  assert.deepEqual(
    [messages, await started.next('held', { signal: t.signal })],
    [[{ type: 'held', by: 1 }], { type: 'held', by: 1 }],
  );
});

test('readyMessage is the first message that the ready function selects, not an earlier or a later one', async () => {
  // Act
  await using started = await node(
    "for (let n = 1; n <= 3; n++) process.send({ type: 'listening', n }); setInterval(() => {}, 1000);",
  ).start({ ready: { message: (message) => Number(message['n']) >= 2 } });

  // Assert
  assert.deepEqual(started.readyMessage, { type: 'listening', n: 2 });
});

test('(types) a NodeProcess has readyLine only after a ready line, and readyMessage only after a ready message', () => {
  // Assert: only the type checker reads these starts, so none runs.
  const typed = async (command: NodeCommand): Promise<unknown[]> => {
    const atLine = await command.start({ ready: { line: 'x' } });
    const atMessage = await command.start({ ready: { message: 'x' } });
    const atOnce = await command.start();
    const readyLine: string = atLine.readyLine;
    const readyMessage: Message = atMessage.readyMessage;
    // @ts-expect-error a ready line is no message
    const lineMessage: unknown = atLine.readyMessage;
    // @ts-expect-error a ready message is no line
    const messageLine: unknown = atMessage.readyLine;
    // @ts-expect-error a start with no ready waited for no line
    const onceLine: unknown = atOnce.readyLine;
    // @ts-expect-error a start with no ready waited for no message
    const onceMessage: unknown = atOnce.readyMessage;
    return [
      readyLine,
      readyMessage,
      lineMessage,
      messageLine,
      onceLine,
      onceMessage,
    ];
  };
  assert.equal(typeof typed, 'function');
});

test('a ready function sees each message once, in the order sent', async () => {
  // Arrange
  const seen: unknown[] = [];

  // Act
  await using _started = await node(
    "for (let n = 1; n <= 3; n++) setTimeout(() => process.send({ type: 'tick', n }), n * 50); setInterval(() => {}, 1000);",
  ).start({
    ready: {
      message: (message) => {
        seen.push(message['n']);
        return message['n'] === 3;
      },
    },
  });

  // Assert
  assert.deepEqual(seen, [1, 2, 3]);
});

test('a source that throws before its ready message rejects the start with ProcessEndedError, whose stderr holds the thrown error', async () => {
  // Act
  const started = node(
    "const token = 'secret'; throw new Error('config missing');",
  ).start({ ready: { message: 'held' } });

  // Assert
  await assert.rejects(started, (error) => {
    assert.ok(error instanceof ProcessEndedError);
    assert.deepEqual(error.end, { exitCode: 1 });
    assert.match(error.stderr, /Error: config missing/);
    assert.match(
      error.message,
      /^the helper ended \(exit code 1\) before it was ready: /,
    );
    return true;
  });
});

test('an abort before the ready message rejects the start with its reason, and the group is empty when it settles', async (t) => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('process-');
  const pids = join(folder.path, 'pids');
  const controller = new AbortController();
  const reason = new Error('gave up');
  const started = node(
    `(await import('node:fs')).writeFileSync(${JSON.stringify(pids)}, process.pid + '\\n'); setInterval(() => {}, 1000);`,
    { clock: createClock() },
  ).start({ ready: { message: 'held' }, signal: controller.signal });
  const pgid = groupOf(await pidIn(pids, t.signal));
  try {
    // Act
    controller.abort(reason);

    // Assert
    await assert.rejects(started, (error) => error === reason);
    assert.equal(groupExists(pgid), false);
  } finally {
    killGroup(pgid);
  }
});

test('a ready function that throws rejects the start with its error, and the group is empty when it settles', async () => {
  // Arrange
  const boom = new Error('cannot read the message');
  const groups: number[] = [];

  // Act
  const started = node(
    "process.send({ type: 'held' }); setInterval(() => {}, 1000);",
    { clock: createClock() },
  ).start({
    admit: (child) => {
      if (child.pid !== undefined) groups.push(child.pid);
    },
    ready: {
      message: () => {
        throw boom;
      },
    },
  });

  // Assert
  try {
    await assert.rejects(started, (error) => error === boom);
    assert.equal(groups.length, 1);
    assert.deepEqual(groups.map(groupExists), [false]);
  } finally {
    groups.forEach(killGroup);
  }
});

test('an abort after the ready message stops the process, and its end is SIGTERM', async () => {
  // Arrange
  const controller = new AbortController();
  await using started = await node(
    "process.send({ type: 'held' }); setInterval(() => {}, 1000);",
  ).start({ ready: { message: 'held' }, signal: controller.signal });

  // Act
  controller.abort(new Error('done'));

  // Assert
  assert.deepEqual(await started.process.ended, { signal: 'SIGTERM' });
});

test('a stop while a child outside the group holds the IPC channel gives its messages until the grace has passed on the clock since the group was gone, and then the end; a next that waits rejects with that end, and the child lives on', async (t) => {
  // Arrange: the child opens the channel that the program hands to it.
  const clock = new CountedClock();
  const holder = `process.on('SIGUSR2', () => process.send({ type: 'late' }));
    process.send({ type: 'up', pid: process.pid });
    setInterval(() => {}, 1000);`;
  const started = await node(
    `import { spawn } from 'node:child_process';
     spawn(process.execPath, ['-e', ${JSON.stringify(holder)}], {
       detached: true,
       stdio: ['ignore', 'ignore', 'ignore', 4],
       env: { NODE_CHANNEL_FD: '3', NODE_CHANNEL_SERIALIZATION_MODE: 'advanced' },
     });
     setInterval(() => {}, 1000);`,
    { clock, grace: 3000 },
  ).start({ ready: { message: 'up' } });
  const child = Number(started.readyMessage['pid']);
  using _child = new Processes([child]);
  const next = started
    .next('never', { signal: t.signal })
    .catch((error: unknown) => error);
  let settled = false;

  try {
    // Act: the clock stands still until the stop has seen the empty group and
    // its second wait has begun, so the grace ends at 3000.
    const stopped = started.process.stop().finally(() => {
      settled = true;
    });
    await poll(async () => (clock.waits === 2 ? true : undefined), {
      interval: 5,
      clock: globalThis,
      signal: t.signal,
    });
    await clock.tickAsync(2999);
    process.kill(child, 'SIGUSR2');
    await started.next('late', { signal: t.signal });
    const settledBefore = settled;
    await clock.tickAsync(1);
    const end = await untilAborted(stopped, t.signal);

    // Assert
    assert.deepEqual([settledBefore, end], [false, { signal: 'SIGTERM' }]);
    const error = await next;
    assert.ok(error instanceof ProcessEndedError);
    assert.deepEqual(error.end, { signal: 'SIGTERM' });
    assert.equal(running(child), true);
  } finally {
    killGroup(started.process.pid);
  }
});

void test.each(
  [
    [
      'after a program was killed in the middle of a message, a stop gives the end, a next that waits rejects with it after the whole messages, and the caller ends by itself while that child lives on',
      killedInAMessage,
      sleeps,
      `const started = await command.start();
       // Else execa lets the caller end once it stops waiting for the channel.
       started.process.ref();
       const seen = [];
       const next = started
         .next((message) => void seen.push(message.type), { signal: limit })
         .catch((error) => [error.name, error.end]);
       await started.process.exited;
       const end = await untilAborted(started.process.stop(), limit);
       console.log(JSON.stringify({ end, next: await next, seen }));`,
      '{"end":{"signal":"SIGKILL"},"next":["ProcessEndedError",{"signal":"SIGKILL"}],"seen":["first","second"]}\n',
      true,
    ],
    [
      'after a program was killed in the middle of a message, the caller runs on when that child ends after a stop',
      killedInAMessage,
      sleeps,
      `const started = await command.start();
       await started.process.exited;
       await untilAborted(started.process.stop(), limit);
       const [, holder] = await pidsIn(pids, limit);
       process.kill(holder, 'SIGKILL');
       await new Processes([holder]).gone(limit);
       // The end of the socket is there now, and a turn of the event loop reads it.
       await setImmediate();
       await setImmediate();
       console.log('runs on');`,
      'runs on\n',
      false,
    ],
    [
      'after a program was killed in the middle of a message, the caller runs on when that child sends messages after a stop, and the send fails',
      killedInAMessage,
      sends,
      `const started = await command.start();
       await started.process.exited;
       await untilAborted(started.process.stop(), limit);
       const [, holder] = await pidsIn(pids, limit);
       await writeFile(pids + '.go', '');
       await new Processes([holder]).gone(limit);
       console.log(await readFile(pids + '.sent', 'utf8'));`,
      'failed\n',
      false,
    ],
    [
      "after a program was killed in the middle of a message, a send after a stop gives its error to the 'error' listener of the caller, and the caller runs on",
      killedInAMessage,
      sleeps,
      `const seen = [];
       let child;
       const started = await command.start({
         admit: (admitted) => {
           child = admitted;
           child.on('error', (error) => seen.push(error.code));
         },
       });
       await started.process.exited;
       await untilAborted(started.process.stop(), limit);
       child.send({ type: 'late' });
       await setImmediate();
       console.log(seen.join());`,
      'ERR_IPC_CHANNEL_CLOSED\n',
      true,
    ],
    [
      'after a program was killed in the middle of a message, an aborted run() rejects with the reason of the abort',
      killedInAMessage,
      sleeps,
      `const controller = new AbortController();
       const run = command.run({ signal: controller.signal }).catch((reason) => reason);
       const [pid] = await pidsIn(pids, limit);
       await new Processes([pid]).gone(limit);
       // What the program left in the socket is read in a turn of the event loop.
       await setImmediate();
       await setImmediate();
       controller.abort('gave up');
       console.log(await untilAborted(run, limit));`,
      'gave up\n',
      true,
    ],
    [
      'while a handle that the caller sent has no acknowledgement, a stop gives the end, a next that waits rejects with it, and the caller ends by itself while that child lives on',
      deaf,
      sleeps,
      `const { started } = await startWithAHandle(() => {});
       started.process.ref();
       const next = started
         .next('never', { signal: limit })
         .catch((error) => [error.name, error.end]);
       const end = await untilAborted(started.process.stop(), limit);
       console.log(JSON.stringify({ end, next: await next }));`,
      '{"end":{"signal":"SIGTERM"},"next":["ProcessEndedError",{"signal":"SIGTERM"}]}\n',
      true,
    ],
    [
      'while a handle that the caller sent has no acknowledgement, a ref() after a stop does not keep the caller running while that child lives on',
      deaf,
      sleeps,
      `const { started } = await startWithAHandle(() => {});
       await untilAborted(started.process.stop(), limit);
       started.process.ref();
       console.log('stopped');`,
      'stopped\n',
      true,
    ],
    [
      "while a handle that the caller sent has no acknowledgement, the caller runs on when that child ends after a stop, and no 'error' listener is left",
      deaf,
      sleeps,
      `const { child, started } = await startWithAHandle(() => {});
       await untilAborted(started.process.stop(), limit);
       const closed = new Promise((resolve) => child.once('close', resolve));
       const [, holder] = await pidsIn(pids, limit);
       process.kill(holder, 'SIGKILL');
       // The channel no longer keeps this program running, so a timer does.
       const running = setInterval(() => {}, 1000);
       await untilAborted(closed, limit);
       clearInterval(running);
       console.log(String(child.listenerCount('error')));`,
      '0\n',
      false,
    ],
    [
      "while a handle that the caller sent has no acknowledgement, a send after a stop gives its error to a once('error') listener of the caller, and the caller runs on",
      deaf,
      sleeps,
      `const seen = [];
       const { child, started } = await startWithAHandle((admitted) =>
         admitted.once('error', (error) => seen.push(error.code)),
       );
       await untilAborted(started.process.stop(), limit);
       child.send({ type: 'late' });
       await setImmediate();
       console.log(seen.join());`,
      'ERR_IPC_CHANNEL_CLOSED\n',
      true,
    ],
    [
      "while a handle that the caller sent has no acknowledgement, a send after a stop throws its error when the caller has no 'error' listener",
      deaf,
      sleeps,
      `const seen = [];
       process.on('uncaughtException', (error) => seen.push(error.code));
       const { child, started } = await startWithAHandle(() => {});
       await untilAborted(started.process.stop(), limit);
       child.send({ type: 'late' });
       await setImmediate();
       console.log(seen.join());`,
      'ERR_IPC_CHANNEL_CLOSED\n',
      true,
    ],
    [
      "while a handle that the caller sent has no acknowledgement, the caller hears one 'disconnect' when that child acknowledges it after a stop",
      deaf,
      acknowledges,
      `let heard = 0;
       const { started } = await startWithAHandle((admitted) =>
         admitted.on('disconnect', () => heard++),
       );
       await untilAborted(started.process.stop(), limit);
       const [, holder] = await pidsIn(pids, limit);
       await writeFile(pids + '.go', '');
       await new Processes([holder]).gone(limit);
       console.log(String(heard));`,
      '1\n',
      false,
    ],
  ] as const,
  ([name, program, holder, body, output, lives]) =>
    test(`with a child outside the group that holds the IPC channel, ${name}`, async (t) => {
      // Arrange: a caller of its own, because only its exit tells whether an
      // error ended it, or what kept it running. At the limit it ends with an
      // exit code, whatever still holds it.
      await using folder = await new TemporaryFiles().directory('process-');
      const pids = join(folder.path, 'pids');
      const caller = node(
        `import { once } from 'node:events';
         import { readFile, writeFile } from 'node:fs/promises';
         import { createServer } from 'node:net';
         import { setImmediate } from 'node:timers/promises';
         import { untilAborted } from '@zukhruf/async';
         import { NodeCommand } from ${JSON.stringify(index)};
         import { Processes, pidsIn } from ${JSON.stringify(import.meta.resolve('./testing/processes.ts'))};
         const pids = ${JSON.stringify(pids)};
         const limit = AbortSignal.timeout(10_000);
         limit.addEventListener('abort', () => {
           console.log('still runs at the limit');
           process.exit(1);
         });
         const command = new NodeCommand(${JSON.stringify(program(pids, holder(pids)))}, { clock: globalThis, env: {}, grace: 200 });
         const startWithAHandle = async (admit) => {
           let child;
           const started = await command.start({
             ready: { message: 'up' },
             admit: (admitted) => {
               child = admitted;
               admit(admitted);
             },
           });
           const server = createServer().listen(0);
           await once(server, 'listening');
           child.send({ type: 'handle' }, server, () => {});
           server.close();
           return { child, started };
         };
         ${body}`,
        {
          cwd: import.meta.dirname,
          env: process.env,
          // Else the caller loads the dist of @zukhruf/async, which a build can
          // replace while it runs.
          nodeOptions: ['--conditions=@zukhruf/source'],
        },
      );

      try {
        // Act
        const run = await caller.run({ signal: t.signal });

        // Assert
        const [, child] = await pidsOf(pids);
        assert.deepEqual(
          {
            exitCode: run.exitCode,
            output: run.output,
            lives: child !== undefined && running(child),
          },
          { exitCode: 0, output, lives },
        );
      } finally {
        new Processes(await pidsOf(pids))[Symbol.dispose]();
      }
    }),
);

void test.each(
  [
    [
      'the start that waits for its ready message rejects with ProcessEndedError, whose stderr holds what the source threw',
      "throw new Error('config missing');",
      `const error = await untilAborted(starting, limit).catch((reason) => reason);
       const { name, end, stderr } = error;
       console.log(JSON.stringify([name, end, String(stderr).includes('config missing')]));`,
      '["ProcessEndedError",{"exitCode":1},true]\n',
    ],
    [
      "ended settles, a next that waits rejects with that end, and the caller hears one 'disconnect'",
      // Never reads the channel, so the handle is never acknowledged.
      `process.send({ type: 'up' });
       Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);`,
      `const started = await starting;
       const ended = untilAborted(started.process.ended, limit).catch((error) => error.name);
       const next = started
         .next('never', { signal: limit })
         .catch((error) => [error.name, error.end]);
       started.process.signal('SIGKILL');
       console.log(JSON.stringify([await ended, await next, heard]));`,
      '[{"signal":"SIGKILL"},["ProcessEndedError",{"signal":"SIGKILL"}],1]\n',
    ],
  ] as const,
  ([name, source, body, output]) =>
    test(`when the program ends before it acknowledges a handle that admit sent, with no stop, ${name}`, async (t) => {
      // Arrange: a caller of its own has a limit, so a wait that hangs shows in
      // its output.
      const caller = node(
        `import { once } from 'node:events';
         import { createServer } from 'node:net';
         import { untilAborted } from '@zukhruf/async';
         import { NodeCommand } from ${JSON.stringify(index)};
         const limit = AbortSignal.timeout(10_000);
         const server = createServer().listen(0);
         await once(server, 'listening');
         let heard = 0;
         const starting = new NodeCommand(${JSON.stringify(source)}, { clock: globalThis, env: {} }).start({
           ready: { message: 'up' },
           admit: (child) => {
             child.on('disconnect', () => heard++);
             child.send({ type: 'handle' }, server, () => {});
           },
         });
         ${body}
         process.exit();`,
        {
          cwd: import.meta.dirname,
          env: process.env,
          // Else the caller loads the dist of @zukhruf/async, which a build can
          // replace while it runs.
          nodeOptions: ['--conditions=@zukhruf/source'],
        },
      );

      // Act
      const run = await caller.run({ signal: t.signal });

      // Assert
      assert.deepEqual([run.exitCode, run.output], [0, output]);
    }),
);

test('start({ ready: { line } }) of a NodeCommand resolves at that line of stdout, and readyLine is that line', async () => {
  // Arrange
  const startedAt = performance.now();

  // Act
  await using started = await node(
    "setTimeout(() => console.log('listening'), 300); setInterval(() => {}, 1000);",
  ).start({ ready: { line: 'listening' } });

  // Assert
  assert.ok(performance.now() - startedAt >= 300);
  assert.equal(started.readyLine, 'listening');
  assert.equal(
    (await started.process.lines()[Symbol.asyncIterator]().next()).value,
    'listening',
  );
});

test('send(message) reaches process.on(message) of the source', async (t) => {
  // Arrange
  await using started = await node(
    "process.on('message', (message) => process.send({ type: 'echo', message }));",
  ).start();

  // Act
  started.send({ type: 'ping', n: 1 });

  // Assert
  assert.deepEqual(await started.next('echo', { signal: t.signal }), {
    type: 'echo',
    message: { type: 'ping', n: 1 },
  });
});

test('send after the end throws ERR_IPC_CHANNEL_CLOSED at the call', async () => {
  // Arrange
  await using started = await node('process.exitCode = 0;').start();
  await started.process.ended;

  // Act
  const send = () => started.send({ type: 'late' });

  // Assert
  assert.throws(send, { code: 'ERR_IPC_CHANNEL_CLOSED' });
});

test('admit gets the IPC-carrying ChildProcess, and a listener that it attaches sees the first message, sent at once', async (t) => {
  // Arrange
  const seen: unknown[] = [];
  const children: unknown[] = [];

  // Act
  await using started = await node(
    "process.send({ type: 'first' }); setInterval(() => {}, 1000);",
  ).start({
    admit: (child) => {
      children.push(child);
      child.on('message', (message) => {
        seen.push(message);
      });
    },
  });
  await started.next('first', { signal: t.signal });

  // Assert
  assert.equal(children.length, 1);
  assert.ok(children[0] instanceof ChildProcess);
  assert.deepEqual(seen, [{ type: 'first' }]);
});

test('an admit that throws rejects the start with its error, and the group is empty when it settles', async () => {
  // Arrange
  const refused = new Error('the coordinator is full');
  const groups: number[] = [];

  // Act
  const started = node('setInterval(() => {}, 1000);', {
    clock: createClock(),
  }).start({
    admit: (child) => {
      if (child.pid !== undefined) groups.push(child.pid);
      throw refused;
    },
  });

  // Assert
  try {
    await assert.rejects(started, (error) => error === refused);
    assert.equal(groups.length, 1);
    assert.deepEqual(groups.map(groupExists), [false]);
  } finally {
    groups.forEach(killGroup);
  }
});

test('run() runs the source to its end and gives its exit code, stdout and stderr, with no throw at a non-zero exit', async () => {
  // Act
  const completed = await node(
    "process.stdout.write('out\\n'); process.stderr.write('err\\n'); process.exitCode = 4;",
  ).run();

  // Assert
  assert.deepEqual(
    {
      exitCode: completed.exitCode,
      stdout: completed.stdout,
      stderr: completed.stderr,
      output: completed.output.split('\n').sort(),
    },
    {
      exitCode: 4,
      stdout: 'out\n',
      stderr: 'err\n',
      output: ['', 'err', 'out'],
    },
  );
});

test('run() keeps an IPC channel: process.send in the source does not throw', async () => {
  // Act
  const completed = await node(
    "process.send({ type: 'done' }); console.log(typeof process.send);",
  ).run();

  // Assert
  assert.deepEqual([completed.exitCode, completed.stdout], [0, 'function\n']);
});

test('run({ input }) writes the input to stdin of the source', async () => {
  // Act
  const completed = await node(
    "let text = ''; for await (const chunk of process.stdin) text += chunk; console.log(text.toUpperCase());",
  ).run({ input: 'hello' });

  // Assert
  assert.equal(completed.stdout, 'HELLO\n');
});

test('an abort of run() rejects with its reason once the group is empty', async (t) => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('process-');
  const pids = join(folder.path, 'pids');
  const controller = new AbortController();
  const reason = new Error('gave up');
  const run = node(
    `(await import('node:fs')).writeFileSync(${JSON.stringify(pids)}, process.pid + '\\n'); setInterval(() => {}, 1000);`,
    { clock: createClock() },
  ).run({ signal: controller.signal });
  const pgid = groupOf(await pidIn(pids, t.signal));
  try {
    // Act
    controller.abort(reason);

    // Assert
    await assert.rejects(run, (error) => error === reason);
    assert.equal(groupExists(pgid), false);
  } finally {
    killGroup(pgid);
  }
});

test('an abort of run() rejects with its reason once the group is gone, also while a child that left the group holds the IPC channel', async (t) => {
  // Arrange: a run that waited for the channel would end with the child, and
  // one that waited out the grace would time out here.
  await using folder = await new TemporaryFiles().directory('process-');
  const pids = join(folder.path, 'pids');
  const controller = new AbortController();
  const reason = new Error('gave up');
  const run = node(
    `import { spawn } from 'node:child_process';
     import { writeFileSync } from 'node:fs';
     const child = spawn(${JSON.stringify(sleep)}, ['60'], { detached: true, stdio: ['ignore', 'ignore', 'ignore', 4] });
     writeFileSync(${JSON.stringify(pids)}, process.pid + '\\n' + child.pid + '\\n');
     setInterval(() => {}, 1000);`,
    { grace: 3_600_000 },
  ).run({ signal: controller.signal });
  const [pid, child] = await pidsIn(pids, t.signal);
  using _child = new Processes([child]);
  try {
    // Act
    controller.abort(reason);
    const rejected = assert.rejects(run, (error) => error === reason);
    await untilAborted(rejected, t.signal);

    // Assert
    assert.deepEqual([groupExists(pid), running(child)], [false, true]);
  } finally {
    killGroup(pid);
  }
});

test('nodeOptions come before the source, in start and in run: the source sees them first in process.execArgv', async (t) => {
  // Arrange
  const nodeOptions = ['--no-warnings', '--max-old-space-size=128'];
  const command = node(
    "const flags = process.execArgv.slice(0, 3); if (process.send) process.send({ type: 'flags', flags }); console.log(JSON.stringify(flags));",
    { nodeOptions },
  );

  // Act
  await using started = await command.start();
  const sent = await started.next('flags', { signal: t.signal });
  const completed = await command.run();

  // Assert
  const expected = [...nodeOptions, '--input-type=module'];
  assert.deepEqual(
    [sent['flags'], JSON.parse(completed.stdout)],
    [expected, expected],
  );
});

test('the source runs as an ES module: an import and a top-level await work, and a bare import resolves from the folder of the command', async (t) => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('process-');
  const probe = join(folder.path, 'node_modules', 'zukhruf-probe');
  await mkdir(probe, { recursive: true });
  await writeFile(
    join(probe, 'package.json'),
    JSON.stringify({
      name: 'zukhruf-probe',
      type: 'module',
      exports: './index.js',
    }),
  );
  await writeFile(
    join(probe, 'index.js'),
    "export const answer = 'from the cwd';",
  );

  // Act
  await using started = await node(
    `import { join } from 'node:path';
     import { answer } from 'zukhruf-probe';
     const joined = await Promise.resolve(join('a', 'b'));
     process.send({ type: 'module', joined, answer, require: typeof require });
     setInterval(() => {}, 1000);`,
    { cwd: folder.path },
  ).start();

  // Assert
  assert.deepEqual(await started.next('module', { signal: t.signal }), {
    type: 'module',
    joined: 'a/b',
    answer: 'from the cwd',
    require: 'undefined',
  });
});

test('process.pid is the pid of the Node.js that runs the source: SIGSTOP stops its messages, SIGCONT resumes them, SIGKILL ends it', async (t) => {
  // Arrange: each tick says when it was sent, on the monotonic clock that the
  // processes of the machine share.
  const now = () => Number(process.hrtime.bigint());
  const sentAt = ({ at }: Message) => (typeof at === 'number' ? at : 0);
  const source =
    "process.send({ type: 'pid', pid: process.pid }); setInterval(() => process.send({ type: 'tick', at: Number(process.hrtime.bigint()) }), 10);";
  await using started = await node(source).start({ ready: { message: 'pid' } });
  await using witness = await node(source).start({ ready: { message: 'pid' } });
  const { pid } = await started.next('pid', { signal: t.signal });
  assert.equal(started.process.pid, pid);

  // Act: the process stays stopped while a process of the same source sends
  // ten ticks.
  process.kill(started.process.pid, 'SIGSTOP');
  await poll(
    async () =>
      execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], {
        encoding: 'utf8',
      }).startsWith('T') || undefined,
    { interval: 10, signal: t.signal, clock: globalThis },
  );
  const stoppedAt = now();
  let ticks = 0;
  await witness.next(
    (message) => sentAt(message) > stoppedAt && ++ticks === 10,
    { signal: t.signal },
  );
  const resumedAt = now();
  process.kill(started.process.pid, 'SIGCONT');
  await started.next((message) => sentAt(message) > resumedAt, {
    signal: t.signal,
  });
  const stopped = started.messages.filter(
    (message) => sentAt(message) > stoppedAt && sentAt(message) <= resumedAt,
  ).length;
  process.kill(started.process.pid, 'SIGKILL');

  // Assert
  assert.equal(stopped, 0);
  assert.deepEqual(await started.process.ended, { signal: 'SIGKILL' });
});

test('a NodeProcess whose parent is killed with SIGKILL ends, and so does its child', async (t) => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('process-');
  const pids = join(folder.path, 'pids');
  const source = `const { spawn } = await import('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    (await import('node:fs')).writeFileSync(${JSON.stringify(pids)}, process.pid + '\\n' + child.pid + '\\n');
    setInterval(() => {}, 1000);`;
  const parent = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { NodeCommand } from ${JSON.stringify(index)};
       await new NodeCommand(${JSON.stringify(source)}, { clock: globalThis, env: {} }).start();
       setInterval(() => {}, 1000);`,
    ],
    { stdio: 'ignore' },
  );
  const exited = once(parent, 'exit');
  using processes = new Processes(await pidsIn(pids, t.signal));

  // Act
  parent.kill('SIGKILL');
  await exited;

  // Assert
  assert.equal(await processes.gone(t.signal), true);
});

/** macOS adds this to the environment of each process that it starts (probed 2026-11-27). */
const withoutMacOs = (env: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(env).filter(([name]) => name !== '__CF_USER_TEXT_ENCODING'),
  );

/** The environment that a process sent. */
function variables(env: unknown): Record<string, unknown> {
  if (typeof env !== 'object' || env === null)
    throw new TypeError('The process sent no environment');
  return { ...env };
}

test('the source gets the given environment and nothing else', async (t) => {
  // Arrange
  await using started = await node(
    "process.send({ type: 'env', env: { ...process.env } }); setInterval(() => {}, 1000);",
    { env: { ZUKHRUF_GIVEN: 'yes', ZUKHRUF_LEFT_OUT: undefined } },
  ).start();

  // Act
  const { env } = await started.next('env', { signal: t.signal });

  // Assert
  assert.deepEqual(withoutMacOs(variables(env)), { ZUKHRUF_GIVEN: 'yes' });
});

test('the source gets an OLDPWD that is not a folder and a _, which the shell of the keeper would drop or set', async (t) => {
  // Arrange
  await using started = await node(
    "process.send({ type: 'env', env: { ...process.env } }); setInterval(() => {}, 1000);",
    { env: { OLDPWD: '/nonexistent', _: '/x' } },
  ).start();

  // Act
  const { env } = await started.next('env', { signal: t.signal });

  // Assert
  assert.deepEqual(withoutMacOs(variables(env)), {
    OLDPWD: '/nonexistent',
    _: '/x',
  });
});

test('with env: process.env, the source gets the whole environment of this process', async (t) => {
  // Arrange
  await using started = await node(
    "process.send({ type: 'env', env: { ...process.env } }); setInterval(() => {}, 1000);",
    { env: process.env },
  ).start();

  // Act
  const { env } = await started.next('env', { signal: t.signal });

  // Assert
  assert.deepEqual(
    withoutMacOs(variables(env)),
    withoutMacOs({ ...process.env }),
  );
});

test('the disposal stops the group: ended gives SIGTERM, a child of the source ends, and the disposal resolves when stdout has closed', async (t) => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('process-');
  const pids = join(folder.path, 'pids');
  const started = await node(
    `const { spawn } = await import('node:child_process');
     const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
     (await import('node:fs')).writeFileSync(${JSON.stringify(pids)}, process.pid + '\\n' + child.pid + '\\n');
     console.log('up'); setInterval(() => {}, 1000);`,
    { clock: createClock() },
  ).start({ ready: { line: 'up' } });
  const [pid, child] = await pidsIn(pids, t.signal);
  const pgid = groupOf(pid);
  try {
    // Act
    await started[Symbol.asyncDispose]();

    // Assert
    const emptied = !groupExists(pgid);
    const childEnded = !running(child);
    const lines = await Array.fromAsync(started.process.lines());
    assert.deepEqual(
      [emptied, childEnded, await started.process.ended, lines],
      [true, true, { signal: 'SIGTERM' }, ['up']],
    );
  } finally {
    killGroup(pgid);
  }
});

test('the disposal resolves after the streams closed: the stderr tail holds the text that a process outside the group writes after the group ended', async (t) => {
  // Arrange: the grace is an hour, so only the SIGTERM handler ends the source.
  const started = await node(
    `const { spawn } = await import('node:child_process');
     process.on('SIGTERM', () => {
       spawn(process.execPath, ['-e', "setTimeout(() => process.stderr.write('MARKER'), 200)"], { detached: true, stdio: ['ignore', 'ignore', 'inherit'] });
       process.exit(0);
     });
     process.send({ type: 'up' }); setInterval(() => {}, 1000);`,
    { grace: 3_600_000 },
  ).start({ ready: { message: 'up' } });
  const { pid } = started.process;
  try {
    // Act
    const tail = started[Symbol.asyncDispose]().then(() =>
      started.process.stderrTail(),
    );
    await new Processes([pid]).gone(t.signal);

    // Assert
    assert.ok((await tail).endsWith('MARKER'));
  } finally {
    killGroup(pid);
  }
});

test('the disposal of a source that ignores SIGTERM sends SIGKILL at the grace on the clock', async () => {
  // Arrange
  const clock = createClock();
  const started = await node(
    "process.on('SIGTERM', () => {}); process.send({ type: 'up' }); setInterval(() => {}, 1000);",
    { clock, grace: 3000 },
  ).start({ ready: { message: 'up' } });

  // Act
  const disposed = started[Symbol.asyncDispose]();
  const killedAt = await clock.nextAsync();
  await disposed;

  // Assert
  assert.deepEqual(
    [killedAt, await started.process.ended],
    [3000, { signal: 'SIGKILL' }],
  );
});

test('a second disposal and a disposal after the end resolve', async () => {
  // Arrange
  const live = await node('setInterval(() => {}, 1000);').start();
  const ended = await node('process.exitCode = 2;').start();
  await ended.process.ended;

  // Act
  await live[Symbol.asyncDispose]();
  await live[Symbol.asyncDispose]();
  await ended[Symbol.asyncDispose]();

  // Assert
  assert.deepEqual(
    [await live.process.ended, await ended.process.ended],
    [{ signal: 'SIGTERM' }, { exitCode: 2 }],
  );
});

test('process of a NodeProcess is a PipedProcess: stdin reaches the source, and lines() gives its stdout', async () => {
  // Arrange
  await using started = await node(
    "process.stdin.on('data', (chunk) => console.log('got ' + String(chunk).trim()));",
  ).start();

  // Act
  started.process.stdin.write('hello\n');

  // Assert
  const first = await started.process.lines()[Symbol.asyncIterator]().next();
  assert.equal(first.value, 'got hello');
});

test('the name is argv[1] of the source and names the process in each error', async (t) => {
  // Arrange
  await using started = await node(
    "process.send({ type: 'argv', name: process.argv[1] }); process.once('message', () => process.exit(1));",
  ).start();
  const { name } = await started.next('argv', { signal: t.signal });

  // Act
  started.send({ type: 'end' });
  const next = started.next('never', { signal: t.signal });

  // Assert
  assert.equal(name, 'the helper');
  await assert.rejects(next, /^ProcessEndedError: the helper ended/);
});

test('with no name, the name is the file of Node.js, as for a command', async (t) => {
  // Arrange
  await using started = await new NodeCommand(
    "process.send({ type: 'argv', name: process.argv[1] }); process.once('message', () => process.exit(1));",
    { clock: globalThis, env: {} },
  ).start();
  const { name } = await started.next('argv', { signal: t.signal });

  // Act
  started.send({ type: 'end' });
  const next = started.next('never', { signal: t.signal });

  // Assert
  assert.equal(name, process.execPath);
  await assert.rejects(next, (error) => {
    assert.ok(error instanceof ProcessEndedError);
    assert.ok(error.message.startsWith(`${process.execPath} ended`));
    return true;
  });
});

test('(types) a ready message and admit exist only on NodeCommand#start; a Process has no next or messages; send needs a string type; next needs a signal', async () => {
  // Arrange: only the type checker refuses these calls, so they run a file that ends at once.
  const ends = new Command(await programPath('true'), [], {
    clock: globalThis,
    env: {},
  });
  await using started = await node('process.exitCode = 0;').start();

  // Act
  // @ts-expect-error a command's process has no IPC channel, so no ready message
  const readyMessage = ends.start({ ready: { message: 'held' } });
  const refusedAtTheEnd = assert.rejects(readyMessage, ProcessEndedError);
  // @ts-expect-error a command's process has no IPC channel to admit
  await using admitted = await ends.start({ admit: () => {} });

  // Assert
  await refusedAtTheEnd;
  // @ts-expect-error a Process has no next
  assert.equal(admitted.next, undefined);
  // @ts-expect-error a Process has no messages
  assert.equal(started.process.messages, undefined);
  await started.process.ended;
  // @ts-expect-error a message is an object with a string type
  assert.throws(() => started.send('raw'), { code: 'ERR_IPC_CHANNEL_CLOSED' });
  // @ts-expect-error a type must be a string
  assert.throws(() => started.send({ type: 3 }), {
    code: 'ERR_IPC_CHANNEL_CLOSED',
  });
  // @ts-expect-error a message needs a type
  assert.throws(() => started.send({ kind: 'x' }), {
    code: 'ERR_IPC_CHANNEL_CLOSED',
  });
  // Never called: only the type checker reads these.
  const unsignalled = () => [
    // @ts-expect-error next needs a signal
    started.next('held'),
    // @ts-expect-error next needs a signal, also in its options
    started.next('held', {}),
  ];
  assert.equal(typeof unsignalled, 'function');
});
