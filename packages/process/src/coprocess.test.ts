import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { appendFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';

import { createClock } from '@sinonjs/fake-timers';

import { poll, untilAborted } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import {
  Command,
  type CommandOptions,
  Coprocess,
  OutputCutError,
  ProcessEndedError,
} from './index.ts';
import {
  Processes,
  blockUntil,
  blockUntilExitWaits,
  groupExists,
  groupOf,
  killGroup,
  pidIn,
  running,
} from './testing/processes.ts';

/** The stdio of a child that holds the stdout or the stderr of its program, or both. */
const HOLDS_STDOUT = ['ignore', 'inherit', 'ignore'] as const;
const HOLDS_STDERR = ['ignore', 'ignore', 'inherit'] as const;
const HOLDS_BOTH = ['ignore', 'inherit', 'inherit'] as const;

/** Lives for 60 s, and ends sooner with its group. So a wait that lasts until the outputs close ends too, and fails its assertion. */
const LIVES_ON = 'setTimeout(() => process.exit(), 60_000);';

/**
 * A Node.js process that answers each JSON line with the value it got, or with
 * three lines for {"many":true}, and obeys a few commands.
 */
const ECHO = `
const lines = require('node:readline').createInterface({ input: process.stdin });
let exiting = false;
lines.on('line', (line) => {
  if (exiting) return;
  const value = JSON.parse(line);
  if (value.exit !== undefined) {
    exiting = true;
    const last = value.last === undefined ? '' : JSON.stringify(value.last) + '\\n';
    return process.stderr.write(value.stderr ?? '', () =>
      process.stdout.write(last, () => process.exit(value.exit)),
    );
  }
  if (value.garbage) return process.stdout.write('not json\\n');
  if (value.hang) return process.stdout.write(JSON.stringify({ hanging: true }) + '\\n');
  if (value.many) {
    for (const step of [1, 2, 3]) process.stdout.write(JSON.stringify({ step }) + '\\n');
    return;
  }
  process.stdout.write(JSON.stringify({ echo: value }) + '\\n');
});
`;

const echo = ({
  clock = globalThis,
}: { clock?: CommandOptions['clock'] } = {}) =>
  new Command(process.execPath, ['-e', ECHO], { clock, env: {}, name: 'Echo' });

/** The process of `echo()`, with a child in its group that has `stdio` and runs `source`. */
const echoWithChild = (
  stdio: readonly ('ignore' | 'inherit')[],
  source = LIVES_ON,
) =>
  new Command(
    process.execPath,
    [
      '-e',
      `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(source)}], { stdio: ${JSON.stringify(stdio)} });
       ${ECHO}`,
    ],
    { clock: globalThis, env: {}, name: 'Echo' },
  );

test('a request gets the value that answers it, in order, from one process', async () => {
  // Arrange
  await using coprocess = new Coprocess(await echo().start());

  // Act
  const first = await coprocess.request({ n: 1 });
  const second = await coprocess.request({ n: 2 });

  // Assert
  assert.deepEqual([first, second], [{ echo: { n: 1 } }, { echo: { n: 2 } }]);
});

test('a caller can receive many values for one it sent', async () => {
  // Arrange
  await using coprocess = new Coprocess(await echo().start());

  // Act
  coprocess.send({ many: true });
  const steps = [
    await coprocess.receive(),
    await coprocess.receive(),
    await coprocess.receive(),
  ];

  // Assert
  assert.deepEqual(steps, [{ step: 1 }, { step: 2 }, { step: 3 }]);
});

test('an end fails the receive that waits and each later receive with one ProcessEndedError that holds the end and the stderr tail, as that of ended() does', async () => {
  // Arrange
  await using coprocess = new Coprocess(await echo().start());
  const stderr = `${'x'.repeat(40_000)}the cause`;
  const tail = stderr.slice(-16_384);

  // Act
  const waiting = await coprocess
    .request({ exit: 3, stderr })
    .catch((error: unknown) => error);
  const later = await coprocess.receive().catch((error: unknown) => error);
  const ended = await coprocess.ended();

  // Assert
  assert.ok(waiting instanceof ProcessEndedError);
  for (const error of [waiting, ended]) {
    assert.equal(
      error.message,
      `Echo ended (exit code 3) before it sent a line: ${tail}`,
    );
    assert.deepEqual(error.end, { exitCode: 3 });
    assert.equal(error.stderr, tail);
  }
  assert.equal(later, waiting);
});

void test.each(
  [
    { output: 'stdout', stdio: HOLDS_STDOUT },
    { output: 'stderr', stdio: HOLDS_STDERR },
  ],
  ({ output, stdio }) =>
    test(`a request that waits rejects at the exit of the program, while a child still holds ${output}, and ended() resolves only once the child is gone`, async () => {
      // Arrange
      await using coprocess = new Coprocess(await echoWithChild(stdio).start());
      let closed = false;
      const ended = coprocess.ended().then((error) => {
        closed = true;
        return error;
      });

      // Act
      const error = await coprocess
        .request({ exit: 3, stderr: 'the cause' })
        .catch((reason: unknown) => reason);
      const closedAtTheError = closed;
      await coprocess.process.stop();

      // Assert
      assert.equal(closedAtTheError, false);
      for (const lost of [error, await ended]) {
        assert.ok(lost instanceof ProcessEndedError);
        assert.deepEqual(lost.end, { exitCode: 3 });
        assert.equal(lost.stderr, 'the cause');
      }
    }),
);

test('each answer that the program wrote before its exit comes first, and then the error with the end of its stderr, while a child holds stdout and stderr', async () => {
  // Arrange
  await using coprocess = new Coprocess(
    await echoWithChild(HOLDS_BOTH).start(),
  );
  let closed = false;
  void coprocess.process.ended.then(() => {
    closed = true;
  });
  const values = [1, 2, 3].map((n) => String(n).padStart(60_000, '.'));
  const stderr = `${'x'.repeat(40_000)}the cause`;

  // Act
  for (const value of values) coprocess.send(value);
  coprocess.send({ exit: 3, stderr });
  const received = await Promise.all(values.map(() => coprocess.receive()));
  const error = await coprocess.receive().catch((reason: unknown) => reason);

  // Assert
  assert.equal(closed, false);
  assert.deepEqual(
    received,
    values.map((echo) => ({ echo })),
  );
  assert.ok(error instanceof ProcessEndedError);
  assert.equal(error.stderr, stderr.slice(-16_384));
});

test('a program whose exit is found together with that of another one, while this program is busy, loses neither its last value nor its stderr tail, while a child holds stdout and stderr', async () => {
  // Arrange: this program blocks until the exit of the first one waits. So one
  // poll gives its value and its exit, in this order. At the value it blocks
  // until the exit of the second one waits too. Node.js then finds both exits,
  // and that poll gave no output of the second one.
  await using first = new Coprocess(await echoWithChild(HOLDS_BOTH).start());
  await using second = new Coprocess(await echoWithChild(HOLDS_BOTH).start());
  setTimeout(() => {
    first.send({ exit: 3, last: 'first' });
    blockUntilExitWaits(first.process.pid);
  }, 1);
  assert.equal(await first.receive(), 'first');
  second.send({ exit: 3, last: 'second', stderr: 'the cause' });
  blockUntilExitWaits(second.process.pid);

  // Act
  const value = await second.receive().catch((error: unknown) => error);
  const error = await second.receive().catch((reason: unknown) => reason);

  // Assert
  assert.equal(value, 'second');
  assert.ok(error instanceof ProcessEndedError);
  assert.equal(error.stderr, 'the cause');
});

void test.each(
  [
    { output: 'stderr', stdio: HOLDS_STDERR },
    { output: 'stdout', stdio: HOLDS_STDOUT },
  ],
  ({ output, stdio }) =>
    test(`a request, or a receive after it, rejects at the exit of the program while a child writes a line to ${output} in each turn of the event loop of this program`, async (t) => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('process-', {
        files: { asks: '', writes: '' },
      });
      const pids = join(folder.path, 'pids');
      const asks = join(folder.path, 'asks');
      const writes = join(folder.path, 'writes');
      await using coprocess = new Coprocess(
        await echoWithChild(
          stdio,
          `const { appendFileSync, statSync, writeFileSync } = require('node:fs');
           writeFileSync(${JSON.stringify(pids)}, process.pid + '\\n');
           setInterval(() => {
             if (statSync(${JSON.stringify(writes)}).size === statSync(${JSON.stringify(asks)}).size) return;
             process.${output}.write('"log"\\n');
             appendFileSync(${JSON.stringify(writes)}, '.');
           }, 1);
           ${LIVES_ON}`,
        ).start(),
      );
      const child = await pidIn(pids, t.signal);
      // The child writes one line for each ask. One that writes without an ask
      // fills the pipe while this program is busy, and then it waits for this
      // program at its write.
      const writeOnce = () => {
        appendFileSync(asks, '.');
        const asked = statSync(asks).size;
        blockUntil(
          child,
          `the child wrote line ${asked}`,
          () => statSync(writes).size === asked,
        );
      };

      // Act: each turn of the event loop has a line, so the wait has a bound,
      // in turns.
      let error: unknown = 'still waits';
      const untilLost = async () => {
        await coprocess.request({ exit: 3 });
        for (;;) await coprocess.receive();
      };
      void untilLost().catch((reason: unknown) => {
        error = reason;
      });
      await coprocess.process.exited;
      for (let turn = 0; turn < 100 && error === 'still waits'; turn++) {
        writeOnce();
        await setImmediate();
      }

      // Assert
      assert.ok(error instanceof ProcessEndedError);
      assert.deepEqual(error.end, { exitCode: 3 });
      // The child still writes: this throws when it is gone.
      writeOnce();
    }),
);

test('a program whose exit is found together with that of another one, while this program is busy, does not lose a last value with no line end', async () => {
  // Arrange: as in the test above, no poll before the exit of the second one
  // gave its value. The next poll gives the value, but not the end of stdout.
  await using first = new Coprocess(await echoWithChild(HOLDS_BOTH).start());
  await using second = new Coprocess(
    await new Command(
      process.execPath,
      [
        '-e',
        `process.stdin.once('data', () => process.stdout.write('"second"', () => process.exit(3)));
         process.stdout.write('"up"\\n');`,
      ],
      { clock: globalThis, env: {}, name: 'Last' },
    ).start(),
  );
  assert.equal(await second.receive(), 'up');
  setTimeout(() => {
    first.send({ exit: 3, last: 'first' });
    blockUntilExitWaits(first.process.pid);
  }, 1);
  assert.equal(await first.receive(), 'first');
  second.send('exit');
  blockUntilExitWaits(second.process.pid);

  // Act
  const value = await second.receive().catch((error: unknown) => error);
  const error = await second.receive().catch((reason: unknown) => reason);

  // Assert
  assert.equal(value, 'second');
  assert.ok(error instanceof ProcessEndedError);
  assert.deepEqual(error.end, { exitCode: 3 });
});

test('receives that start after the exit get the values held, and then each rejects with the same error, while a child holds stdout', async () => {
  // Arrange
  await using coprocess = new Coprocess(
    await echoWithChild(HOLDS_STDOUT).start(),
  );
  let closed = false;
  void coprocess.process.ended.then(() => {
    closed = true;
  });
  coprocess.send({ many: true });
  coprocess.send({ exit: 3, last: { n: 'last' } });
  await coprocess.process.exited;

  // Act
  const values = [
    await coprocess.receive(),
    await coprocess.receive(),
    await coprocess.receive(),
    await coprocess.receive(),
  ];
  const first = await coprocess.receive().catch((error: unknown) => error);
  const second = await coprocess
    .request({ n: 1 })
    .catch((error: unknown) => error);

  // Assert
  assert.equal(closed, false);
  assert.deepEqual(values, [
    { step: 1 },
    { step: 2 },
    { step: 3 },
    { n: 'last' },
  ]);
  assert.ok(first instanceof ProcessEndedError);
  assert.deepEqual(first.end, { exitCode: 3 });
  assert.equal(second, first);
});

test('a caller that reads only after the exit gets every value, also those past the 1,024 lines that wait in the package, while a child holds stdout', async () => {
  // Arrange: 3 writes of 1,100 numbers, apart, so each is a chunk of its own.
  await using coprocess = new Coprocess(
    await new Command(
      process.execPath,
      [
        '-e',
        `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(LIVES_ON)}], { stdio: ${JSON.stringify(HOLDS_STDOUT)} });
         let n = 0;
         const write = () => {
           if (n === 3300) process.exit(3);
           const lines = Array.from({ length: 1100 }, () => n++ + '\\n');
           process.stdout.write(lines.join(''), () => setTimeout(write, 50));
         };
         write();`,
      ],
      { clock: globalThis, env: {}, name: 'Counter' },
    ).start(),
  );
  let closed = false;
  void coprocess.process.ended.then(() => {
    closed = true;
  });
  await coprocess.process.exited;
  // By then the package has read what the program left in its pipes.
  for (let turn = 0; turn < 10; turn++) await setImmediate();

  // Act
  const values: unknown[] = [];
  let error: unknown;
  while (error === undefined)
    try {
      values.push(await coprocess.receive());
    } catch (reason) {
      error = reason;
    }

  // Assert
  assert.equal(closed, false);
  assert.ok(error instanceof ProcessEndedError);
  assert.deepEqual(
    values,
    Array.from({ length: 3300 }, (_, n) => n),
  );
});

test('a line that a child writes after a receive rejected at the exit reaches lines() of the process and no receive', async () => {
  // Arrange: the child says that it listens to the signal.
  await using coprocess = new Coprocess(
    await echoWithChild(
      HOLDS_STDOUT,
      `process.on('SIGUSR2', () => process.stdout.write('"late"\\n'));
       process.stdout.write('"up"\\n');
       ${LIVES_ON}`,
    ).start(),
  );
  assert.equal(await coprocess.receive(), 'up');
  const lost = await coprocess
    .request({ exit: 3 })
    .catch((error: unknown) => error);
  assert.ok(lost instanceof ProcessEndedError);

  // Act
  coprocess.process.signal('SIGUSR2', { to: 'group' });
  const lines: string[] = [];
  for await (const line of coprocess.process.lines()) {
    lines.push(line);
    if (line === '"late"') break;
  }
  const later = await coprocess.receive().catch((error: unknown) => error);

  // Assert
  assert.deepEqual(lines, ['"up"', '"late"']);
  assert.equal(later, lost);
});

test('a receive rejects after the exit while a child has filled the 16 MiB that the package holds with a line that has no end', async (t) => {
  // Arrange: once the program is gone, the child writes 17 MiB. It says when
  // 16 MiB are out, because the last one stays in its pipe.
  const started = await echoWithChild(
    HOLDS_BOTH,
    `${LIVES_ON}
     const program = process.ppid;
     process.stdout.write('"up"\\n');
     const text = 'x'.repeat(1024 * 1024);
     let i = 0;
     const write = () => {
       if (i === 16) process.stderr.write('full');
       if (i++ < 17) process.stdout.write(text, write);
     };
     const gone = setInterval(() => {
       if (process.ppid === program) return;
       clearInterval(gone);
       write();
     }, 5);`,
  ).start();
  await using coprocess = new Coprocess(started);
  assert.equal(await coprocess.receive(), 'up');
  coprocess.send({ exit: 3 });
  await poll(async () => started.stderrTail() === 'full' || undefined, {
    interval: 20,
    clock: globalThis,
    signal: t.signal,
  });

  // Act: the child blocks in its write and never ends by itself, so the wait
  // has a bound, in turns of the event loop.
  let error: unknown = 'still waits';
  void coprocess.receive().catch((reason: unknown) => {
    error = reason;
  });
  for (let turn = 0; turn < 10_000 && error === 'still waits'; turn++)
    await setImmediate();

  // Assert
  assert.ok(error instanceof ProcessEndedError);
  assert.deepEqual(error.end, { exitCode: 3 });
});

test('a line that is not JSON fails only its receive, and the next line still arrives', async () => {
  // Arrange
  await using coprocess = new Coprocess(await echo().start());

  // Act
  const garbage = coprocess.request({ garbage: true });

  // Assert
  await assert.rejects(garbage, (error) => {
    assert.ok(Error.isError(error));
    assert.ok(!(error instanceof ProcessEndedError));
    assert.equal(error.message, 'Echo gave a line that is not JSON');
    assert.ok(error.cause instanceof SyntaxError);
    return true;
  });
  assert.deepEqual(await coprocess.request({ n: 1 }), { echo: { n: 1 } });
});

test('close() ends stdin and resolves with the end of the process, and ended() then resolves with that end', async () => {
  // Arrange
  await using coprocess = new Coprocess(await echo().start());
  assert.deepEqual(await coprocess.request({ n: 1 }), { echo: { n: 1 } });

  // Act
  const end = await coprocess.close();

  // Assert
  assert.deepEqual(end, { exitCode: 0 });
  assert.ok(coprocess.process.stdin.writableEnded);
  const ended = await coprocess.ended();
  assert.ok(ended instanceof ProcessEndedError);
  assert.deepEqual(ended.end, { exitCode: 0 });
});

/**
 * A command that answers nothing and exits with 3 at the end of stdin. Its
 * first line is the pid of its child, which has `stdio` and runs `source`. A
 * child that is detached is outside its group.
 */
const helperWithChild = (
  stdio: readonly ('ignore' | 'inherit')[],
  {
    detached,
    source = LIVES_ON,
    clock = globalThis,
  }: {
    detached: boolean;
    source?: string;
    clock?: CommandOptions['clock'];
  },
) =>
  new Command(
    process.execPath,
    [
      '-e',
      `const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(source)}], ${JSON.stringify({ detached, stdio })});
       process.stdin.resume().on('end', () => process.exit(3));
       process.stdout.write(child.pid + '\\n');`,
    ],
    { clock, env: {}, grace: 500, name: 'Helper' },
  );

void test.each(
  [
    {
      name: 'close()',
      act: (coprocess: Coprocess) => coprocess.close(),
      expected: { exitCode: 3 },
    },
    {
      name: 'stop() of its process',
      act: (coprocess: Coprocess) => coprocess.process.stop(),
      expected: { signal: 'SIGTERM' },
    },
  ],
  ({ name, act, expected }) =>
    test(`${name} resolves with the end of the program once the group is empty, on a clock that stands still, also when a child ends after the program`, async (t) => {
      // Arrange: the child ends 300 ms after its SIGTERM. It says when it handles
      // one, and then closes its stdout, so only the group tells of it.
      const coprocess = new Coprocess(
        await helperWithChild(HOLDS_STDOUT, {
          detached: false,
          clock: createClock(),
          source: `const { closeSync, writeSync } = require('node:fs');
            process.on('SIGTERM', () => setTimeout(() => process.exit(), 300));
            setInterval(() => {}, 1000);
            writeSync(1, '"lingers"\\n');
            closeSync(1);`,
        }).start(),
      );
      const { pid } = coprocess.process;
      try {
        const values = [await coprocess.receive(), await coprocess.receive()];
        assert.ok(values.includes('lingers'));

        // Act
        const end = await untilAborted(act(coprocess), t.signal);

        // Assert
        assert.deepEqual([end, groupExists(pid)], [expected, false]);
      } finally {
        killGroup(pid);
      }
    }),
);

test('close() ends a child in the group that holds stdout, and does not wait for the end of that child by itself, and resolves with the end of the program', async () => {
  // Arrange: the child writes to the file only when it ends by itself.
  await using folder = await new TemporaryFiles().directory('process-', {
    files: { ended: '' },
  });
  const file = join(folder.path, 'ended');
  await using coprocess = new Coprocess(
    await helperWithChild(HOLDS_STDOUT, {
      detached: false,
      source: `setTimeout(() => {
        require('node:fs').writeFileSync(${JSON.stringify(file)}, 'by itself');
        process.exit();
      }, 60_000);`,
    }).start(),
  );
  const child = Number(await coprocess.receive());

  // Act
  const end = await coprocess.close();

  // Assert
  assert.deepEqual(
    { end, runs: running(child), wrote: statSync(file).size },
    { end: { exitCode: 3 }, runs: false, wrote: 0 },
  );
});

void test.each(
  [
    { output: 'stdout', stdio: HOLDS_STDOUT },
    { output: 'stderr', stdio: HOLDS_STDERR },
  ],
  ({ output, stdio }) =>
    test(`close() waits one grace for a child outside the group that holds ${output}, closes the outputs, and resolves with the end of the program while that child lives on`, async () => {
      // Arrange
      await using coprocess = new Coprocess(
        await helperWithChild(stdio, { detached: true }).start(),
      );
      const child = Number(await coprocess.receive());
      using _child = new Processes([child]);

      // Act
      const start = performance.now();
      const end = await coprocess.close();
      const waited = performance.now() - start;
      const lines = await Array.fromAsync(coprocess.process.lines());
      const ended = await coprocess.ended();

      // Assert
      assert.equal(running(child), true);
      assert.deepEqual([end, ended.end], [{ exitCode: 3 }, { exitCode: 3 }]);
      assert.deepEqual(lines, [String(child)]);
      assert.ok(waited > 450, `close() took ${waited} ms`);
    }),
);

test('a program that calls close() and has no more work ends by itself while a child outside the group of the coprocess, which held stdout, lives on', async () => {
  // Arrange: a program of its own, because only its exit tells what kept it running.
  const helper = helperWithChild(HOLDS_STDOUT, { detached: true });
  await using caller = new Coprocess(
    await new Command(
      process.execPath,
      [
        // Else the program loads the dist of @zukhruf/async, which a build can
        // replace while it runs.
        '--conditions=@zukhruf/source',
        '--input-type=module',
        '-e',
        `import { Command, Coprocess } from ${JSON.stringify(import.meta.resolve('./index.ts'))};
         const helper = new Command(process.execPath, ${JSON.stringify(helper.args)}, { clock: globalThis, env: {}, grace: 500 });
         const coprocess = new Coprocess(await helper.start());
         console.log(JSON.stringify(await coprocess.receive()));
         console.log(JSON.stringify(await coprocess.close()));`,
      ],
      {
        clock: globalThis,
        cwd: import.meta.dirname,
        env: process.env,
        name: 'the program',
      },
    ).start(),
  );
  const child = Number(await caller.receive());
  using _child = new Processes([child]);

  // Act
  const end = await caller.receive();
  const exit = await caller.process.exited;

  // Assert
  assert.equal(running(child), true);
  assert.deepEqual([end, exit], [{ exitCode: 3 }, { exitCode: 0 }]);
});

test('a request that waits at close() rejects at the exit of the program, and not at the close of the outputs that a child outside the group holds', async () => {
  // Arrange
  await using coprocess = new Coprocess(
    await helperWithChild(HOLDS_STDOUT, { detached: true }).start(),
  );
  using _child = new Processes([Number(await coprocess.receive())]);
  let closed = false;
  void coprocess.process.ended.then(() => {
    closed = true;
  });
  const waiting = coprocess.request({ n: 1 }).catch((error: unknown) => error);

  // Act
  const closing = coprocess.close();
  const lost = await waiting;
  const closedAtTheError = closed;
  await closing;

  // Assert
  assert.equal(closedAtTheError, false);
  assert.ok(lost instanceof ProcessEndedError);
  assert.deepEqual(lost.end, { exitCode: 3 });
});

test('close() of a program that ignores the end of stdin waits until a stop, and resolves with the end of the stop', async () => {
  // Arrange
  await using coprocess = new Coprocess(
    await new Command(
      process.execPath,
      [
        '-e',
        `process.stdin.resume().on('end', () => process.stdout.write('"ignored"\\n'));
         setInterval(() => {}, 1000);`,
      ],
      { clock: globalThis, env: {}, name: 'Helper' },
    ).start(),
  );
  let settled = false;

  // Act: the program runs on, so the wait has a bound, in turns of the event
  // loop.
  const closing = coprocess.close().finally(() => {
    settled = true;
  });
  const value = await coprocess.receive();
  for (let turn = 0; turn < 100; turn++) await setImmediate();
  const settledBefore = settled;
  await coprocess.process.stop();

  // Assert
  assert.deepEqual([value, settledBefore], ['ignored', false]);
  assert.deepEqual(await closing, { signal: 'SIGTERM' });
});

test('the disposal stops the process group and resolves after its end', async () => {
  // Arrange
  const started = await echo({ clock: createClock() }).start();
  const group = groupOf(started.pid);

  let ended = false;
  void started.ended.then(() => {
    ended = true;
  });

  // Act
  {
    await using coprocess = new Coprocess(started);
    assert.deepEqual(await coprocess.request({ n: 1 }), { echo: { n: 1 } });
  }

  // Assert
  assert.equal(ended, true);
  assert.equal(groupExists(group), false);
  assert.deepEqual(await started.ended, { signal: 'SIGTERM' });
});

test('the lines come before the end: a value written before receive() was called, also one written just before the end, still arrives, and only then the end', async () => {
  // Arrange
  await using coprocess = new Coprocess(await echo().start());
  coprocess.send({ many: true });
  coprocess.send({ exit: 0, last: { n: 'last' } });
  await coprocess.ended();

  // Act
  const values = [
    await coprocess.receive(),
    await coprocess.receive(),
    await coprocess.receive(),
    await coprocess.receive(),
  ];
  const after = await coprocess.receive().catch((error: unknown) => error);

  // Assert
  assert.deepEqual(values, [
    { step: 1 },
    { step: 2 },
    { step: 3 },
    { n: 'last' },
  ]);
  assert.ok(after instanceof ProcessEndedError);
  assert.deepEqual(after.end, { exitCode: 0 });
});

test('when a stop cuts stdout, the receives give the values held, then one fails with the OutputCutError, and each later receive or request with one ProcessEndedError', async () => {
  // Arrange: the child leaves the group. It writes its pid, and 24 numbers of
  // 1 MiB once the program is gone.
  const flood = `const program = process.ppid;
    process.stdout.on('error', () => process.exit());
    process.stdout.write(process.pid + '\\n');
    let i = 0;
    const write = () => {
      if (i === 24) process.exit();
      process.stdout.write(JSON.stringify(String(i++).padStart(1024 * 1024)) + '\\n', write);
    };
    const gone = setInterval(() => {
      if (process.ppid === program) return;
      clearInterval(gone);
      write();
    }, 5);`;
  await using coprocess = new Coprocess(
    await new Command(
      process.execPath,
      [
        '-e',
        `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(flood)}], { detached: true, stdio: ['ignore', 'inherit', 'ignore'] });
         setInterval(() => {}, 1000);`,
      ],
      { clock: globalThis, env: {}, grace: 60_000, name: 'Flooded' },
    ).start(),
  );
  using _child = new Processes([Number(await coprocess.receive())]);

  // Act
  await coprocess.process.stop();
  const values: number[] = [];
  let cut: unknown;
  while (cut === undefined)
    try {
      values.push(Number(await coprocess.receive()));
    } catch (error) {
      cut = error;
    }
  const later = await Promise.all(
    [coprocess.receive(), coprocess.receive(), coprocess.request({ n: 1 })].map(
      (wait) => wait.catch((error: unknown) => error),
    ),
  );

  // Assert
  assert.ok(cut instanceof OutputCutError);
  assert.ok(values.length >= 15);
  assert.deepEqual(
    values,
    values.map((_, i) => i),
  );
  const [first] = later;
  assert.ok(first instanceof ProcessEndedError);
  assert.deepEqual(first.end, (await coprocess.ended()).end);
  for (const error of later) assert.equal(error, first);
});

test('a coprocess and another reader of lines() each get every line', async () => {
  // Arrange
  const started = await echo().start();
  await using coprocess = new Coprocess(started);
  const reader = started.lines()[Symbol.asyncIterator]();

  // Act
  const first = await coprocess.request({ n: 1 });
  coprocess.send({ n: 2 });
  const read = [await reader.next(), await reader.next()];
  const second = await coprocess.receive();

  // Assert
  assert.deepEqual([first, second], [{ echo: { n: 1 } }, { echo: { n: 2 } }]);
  assert.deepEqual(
    read.map(({ value }): unknown => value),
    ['{"echo":{"n":1}}', '{"echo":{"n":2}}'],
  );
});

/** A Node.js process that answers each write with all the text it got so far. */
const RECORDER = `
let got = '';
process.stdin.setEncoding('utf8').on('data', (text) => {
  got += text;
  process.stdout.write(JSON.stringify({ got }) + '\\n');
});
`;

const recorder = () =>
  new Command(process.execPath, ['-e', RECORDER], {
    clock: globalThis,
    env: {},
    name: 'Recorder',
  });

const NO_JSON_TEXT = {
  name: 'TypeError',
  message: 'The value has no JSON text: JSON.stringify gives undefined for it',
};
const BIGINT = {
  name: 'TypeError',
  message: 'Do not know how to serialize a BigInt',
};
const cycle: unknown[] = [];
cycle.push(cycle);

const REFUSED: readonly {
  readonly what: string;
  readonly value: unknown;
  readonly refusal: {
    readonly name: string;
    readonly message: string | RegExp;
  };
}[] = [
  { what: 'undefined', value: undefined, refusal: NO_JSON_TEXT },
  { what: 'a function', value: () => 1, refusal: NO_JSON_TEXT },
  { what: 'a symbol', value: Symbol('n'), refusal: NO_JSON_TEXT },
  {
    what: 'an object whose toJSON gives undefined',
    value: { toJSON: () => undefined },
    refusal: NO_JSON_TEXT,
  },
  { what: 'a bigint', value: 1n, refusal: BIGINT },
  { what: 'an object that holds a bigint', value: { n: 1n }, refusal: BIGINT },
  {
    what: 'a cycle',
    value: cycle,
    refusal: { name: 'TypeError', message: /^Converting circular structure/ },
  },
  {
    what: 'an object whose getter throws',
    value: {
      get n() {
        throw new RangeError('the getter failed');
      },
    },
    refusal: { name: 'RangeError', message: 'the getter failed' },
  },
];

void test.each(REFUSED, ({ what, value, refusal }) =>
  test(`a request of ${what} rejects with ${refusal.name} and writes nothing, and the next request gets its answer`, async () => {
    // Arrange
    await using coprocess = new Coprocess(await recorder().start());

    // Act
    const refused = coprocess.request(value);

    // Assert
    await assert.rejects(refused, refusal);
    assert.deepEqual(await coprocess.request({ n: 1 }), { got: '{"n":1}\n' });
  }),
);

void test.each(REFUSED, ({ what, value, refusal }) =>
  test(`a send of ${what} throws ${refusal.name} at the call and writes nothing`, async () => {
    // Arrange
    await using coprocess = new Coprocess(await recorder().start());

    // Act
    const send = () => coprocess.send(value);

    // Assert
    assert.throws(send, refusal);
    assert.deepEqual(await coprocess.request({ n: 1 }), { got: '{"n":1}\n' });
  }),
);

test('a request of null is sent, because null has a JSON text', async () => {
  // Arrange
  await using coprocess = new Coprocess(await recorder().start());

  // Act
  const answer = await coprocess.request(null);

  // Assert
  assert.deepEqual(answer, { got: 'null\n' });
});

// With no null replacer in `send`, Node 26.15 ends this whole test process here: https://github.com/nodejs/node/issues/66489
test('a request of a flat text of 270 MB reaches the process, and its answer of the same size arrives (the test takes about 1.7 GB of memory)', async () => {
  // Arrange: text from a Buffer is flat.
  const mirror = new Command(
    process.execPath,
    ['-e', 'process.stdin.pipe(process.stdout);'],
    { clock: globalThis, env: {}, name: 'Mirror' },
  );
  await using coprocess = new Coprocess(await mirror.start());
  const text = Buffer.alloc(270_000_000, 'x').toString('latin1');

  // Act
  const answer = await coprocess.request(text);

  // Assert: by hash, because the message of a failed `equal` would hold both texts.
  assert.equal(hash('sha256', String(answer)), hash('sha256', text));
});

// With no null replacer in `send`, Node 26.15 ends this whole test process here: https://github.com/nodejs/node/issues/66489
test('a request of a flat text of 540 MB as JSON rejects with a RangeError and writes nothing, and the next request gets its answer (the test takes about 1.1 GB of memory)', async () => {
  // Arrange
  await using coprocess = new Coprocess(await recorder().start());

  // Act: text from a Buffer is flat, and nothing holds it once the request ended.
  const refused = coprocess.request(
    Buffer.alloc(270_000_000, '"').toString('latin1'),
  );

  // Assert
  await assert.rejects(refused, {
    name: 'RangeError',
    message: 'Invalid string length',
  });
  assert.deepEqual(await coprocess.request({ n: 1 }), { got: '{"n":1}\n' });
});

const SENDS: readonly {
  readonly when: string;
  readonly codes: readonly string[];
  readonly act: (coprocess: Coprocess) => void;
}[] = [
  {
    when: 'while the process ends, past the pipe buffer',
    // The system breaks the pipe, or Node.js sees the end first and cancels
    // the write: which one comes first is a race.
    codes: ['EPIPE', 'ECONNRESET', 'ECANCELED'],
    act: (coprocess: Coprocess) => {
      coprocess.send({ exit: 0 });
      for (let sent = 0; sent < 100; sent++)
        coprocess.send({ padding: 'x'.repeat(10_000) });
    },
  },
  {
    when: 'after stdin.end()',
    codes: ['ERR_STREAM_WRITE_AFTER_END'],
    act: (coprocess: Coprocess) => {
      coprocess.process.stdin.end();
      coprocess.send({ n: 1 });
    },
  },
];

// The failed write emits 'error' on stdin; the listener that execa 10 keeps on stdin takes it.
void test.each(SENDS, ({ when, codes, act }) =>
  test(`a send ${when} fails its write with ${codes.join(' or ')} and does not crash this process, and the end reports what happened`, async () => {
    // Arrange
    await using coprocess = new Coprocess(await echo().start());
    const { stdin } = coprocess.process;
    // A listener of 'close' only: events.once would add an 'error' listener of its own.
    const closed = new Promise<void>((resolve) => {
      stdin.once('close', () => resolve());
    });
    const uncaught: unknown[] = [];
    const record = (error: unknown) => {
      uncaught.push(error);
    };
    process.on('uncaughtException', record);

    try {
      // Act
      act(coprocess);
      await closed;
      const ended = await coprocess.ended();

      // Assert
      assert.equal(stdin.destroyed, true);
      const code: unknown = Reflect.get(Object(stdin.errored), 'code');
      assert.ok(
        codes.some((expected) => expected === code),
        `the write failed with ${String(code)}`,
      );
      assert.deepEqual(uncaught, []);
      assert.deepEqual(ended.end, { exitCode: 0 });
      const lost = await coprocess.receive().catch((error: unknown) => error);
      assert.ok(lost instanceof ProcessEndedError);
      assert.deepEqual(lost.end, ended.end);
    } finally {
      process.off('uncaughtException', record);
    }
  }),
);

void test.each(
  [
    {
      how: 'process.stop()',
      stop: (coprocess: Coprocess) => coprocess.process.stop(),
    },
    {
      how: 'the disposal',
      stop: (coprocess: Coprocess) => coprocess[Symbol.asyncDispose](),
    },
  ],
  ({ how, stop }) =>
    test(`a stop by ${how} while a receive waits rejects it with ProcessEndedError whose end is SIGTERM`, async () => {
      // Arrange
      await using coprocess = new Coprocess(await echo().start());
      assert.deepEqual(await coprocess.request({ hang: true }), {
        hanging: true,
      });
      const waiting = coprocess.receive().catch((error: unknown) => error);

      // Act
      await stop(coprocess);

      // Assert
      const error = await waiting;
      assert.ok(error instanceof ProcessEndedError);
      assert.deepEqual(error.end, { signal: 'SIGTERM' });
      assert.equal(error.message, 'Echo ended (SIGTERM) before it sent a line');
      // A disposal that rejects after the end fails the test.
      await coprocess[Symbol.asyncDispose]();
    }),
);

test('new Coprocess() of an object that no start() gave throws a TypeError', () => {
  assert.throws(() => Reflect.construct(Coprocess, [{ name: 'Echo' }]), {
    name: 'TypeError',
    message: 'A Coprocess takes a process that start() of a command gave',
  });
});

test('new Coprocess(process) takes only a process with stdin and stdout piped, whatever its stderr', async () => {
  // Arrange
  await using noStdin = await echo().start({ stdin: 'ignore' });
  await using noStdout = await echo().start({ stdout: 'ignore' });
  await using stderrStream = await echo().start({ stderr: 'stream' });

  // Act
  // node --test strips the types: the typecheck target proves the @ts-expect-error lines.
  // @ts-expect-error with stdin 'ignore', the process has no stdin to send to
  const withoutStdin = new Coprocess(noStdin);
  // @ts-expect-error with stdout 'ignore', the process has no lines to receive
  const withoutStdout = new Coprocess(noStdout);
  const withStderrStream = new Coprocess(stderrStream);

  // Assert
  assert.equal(withoutStdin.process, noStdin);
  assert.equal(withoutStdout.process, noStdout);
  assert.equal(withStderrStream.process, stderrStream);
});
