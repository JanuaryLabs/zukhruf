import assert from 'node:assert/strict';
import { hash } from 'node:crypto';

import { test } from '@zukhruf/parameterized-test';

import {
  Command,
  Coprocess,
  OutputCutError,
  ProcessEndedError,
} from './index.ts';
import { Processes, groupExists, groupOf } from './testing/processes.ts';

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
    process.stderr.write(value.stderr ?? '');
    return process.stdout.write(
      value.last === undefined ? '' : JSON.stringify(value.last) + '\\n',
      () => process.exit(value.exit),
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

const echo = () =>
  new Command(process.execPath, ['-e', ECHO], {
    clock: globalThis,
    env: {},
    name: 'Echo',
  });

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

test('an end fails the receive that waits and each later receive with the ProcessEndedError that exited() resolves with, holding the end and the stderr tail', async () => {
  // Arrange
  await using coprocess = new Coprocess(await echo().start());
  const stderr = `${'x'.repeat(40_000)}the cause`;
  const tail = stderr.slice(-16_384);

  // Act
  const waiting = await coprocess
    .request({ exit: 3, stderr })
    .catch((error: unknown) => error);
  const later = await coprocess.receive().catch((error: unknown) => error);
  const exited = await coprocess.exited();

  // Assert
  assert.ok(exited instanceof ProcessEndedError);
  assert.equal(
    exited.message,
    `Echo ended (exit code 3) before it sent a line: ${tail}`,
  );
  assert.deepEqual(exited.end, { exitCode: 3 });
  assert.equal(exited.stderr, tail);
  assert.equal(waiting, exited);
  assert.equal(later, exited);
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

test('close() ends stdin and resolves with the end of the process, and exited() then resolves with that end', async () => {
  // Arrange
  await using coprocess = new Coprocess(await echo().start());
  assert.deepEqual(await coprocess.request({ n: 1 }), { echo: { n: 1 } });

  // Act
  const end = await coprocess.close();

  // Assert
  assert.deepEqual(end, { exitCode: 0 });
  assert.ok(coprocess.process.stdin.writableEnded);
  const exited = await coprocess.exited();
  assert.ok(exited instanceof ProcessEndedError);
  assert.deepEqual(exited.end, { exitCode: 0 });
});

test('the disposal stops the process group and resolves after its end', async () => {
  // Arrange
  const started = await echo().start();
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
  const exited = await coprocess.exited();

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
  assert.equal(after, exited);
});

test('when a stop cuts stdout, the receives give the values held, then one fails with the OutputCutError, and each later receive or request with the ProcessEndedError that exited() resolves with', async () => {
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
  const later = await Promise.allSettled([
    coprocess.receive(),
    coprocess.receive(),
    coprocess.request({ n: 1 }),
  ]);

  // Assert
  assert.ok(cut instanceof OutputCutError);
  assert.ok(values.length >= 15);
  assert.deepEqual(
    values,
    values.map((_, i) => i),
  );
  const ended = await coprocess.exited();
  assert.ok(ended instanceof ProcessEndedError);
  assert.deepEqual(
    later,
    later.map(() => ({ status: 'rejected', reason: ended })),
  );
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
      const exited = await coprocess.exited();

      // Assert
      assert.equal(stdin.destroyed, true);
      const code: unknown = Reflect.get(Object(stdin.errored), 'code');
      assert.ok(
        codes.some((expected) => expected === code),
        `the write failed with ${String(code)}`,
      );
      assert.deepEqual(uncaught, []);
      assert.deepEqual(exited.end, { exitCode: 0 });
      assert.equal(
        await coprocess.receive().catch((error: unknown) => error),
        exited,
      );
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
