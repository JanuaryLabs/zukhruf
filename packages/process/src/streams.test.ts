import assert from 'node:assert/strict';
import { once } from 'node:events';
import { type Socket, connect, createServer } from 'node:net';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { buffer, text } from 'node:stream/consumers';

import { poll } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { Command, type PipedProcess, ProcessEndedError } from './index.ts';
import { node } from './testing/node.ts';
import { programPath } from './testing/processes.ts';

const cat = new Command(await programPath('cat'), [], {
  clock: globalThis,
  env: {},
});

/**
 * Writes `first` to `name`, and `late` once its stdin says so. When a write
 * fails, it says the code on its other output and ends with 141, as a CLI does.
 */
const writesAgainWhenTold = (name: 'stdout' | 'stderr') =>
  node(
    `process.${name}.on('error', (error) => {
       require('node:fs').writeSync(${name === 'stdout' ? 2 : 1}, error.code);
       process.exit(141);
     });
     process.${name}.write('first');
     process.stdin.once('data', () => process.${name}.write('late'));`,
  );

/**
 * The two ends of a unix socket: the process gets `theirs`, as `sshd -i` gets
 * its connection, and the test talks through `ours`.
 */
async function socketPair(path: string) {
  const accepted = Promise.withResolvers<Socket>();
  const server = createServer({ pauseOnConnect: true }, (socket) => {
    accepted.resolve(socket);
  });
  server.listen(path);
  await once(server, 'listening');
  const ours = connect(path);
  await once(ours, 'connect');
  const theirs = await accepted.promise;
  return {
    ours,
    theirs,
    [Symbol.asyncDispose]: async () => {
      ours.destroy();
      theirs.destroy();
      server.close();
      await once(server, 'close');
    },
  };
}

test('a reader that breaks out of lines() returns at once while the process runs', async () => {
  // Arrange
  await using started = await node(
    "console.log('first'); setInterval(() => {}, 1000);",
  ).start();

  // Act
  let first: string | undefined;
  for await (const line of started.lines()) {
    first = line;
    break;
  }

  // Assert
  assert.equal(first, 'first');
});

test('after a reader breaks, a later reader gets the lines from the first one, and the lines that came after', async () => {
  // Arrange
  await using started = await node(
    "console.log('one'); process.stdin.once('data', () => console.log('two'));",
  ).start();
  for await (const line of started.lines()) if (line === 'one') break;

  // Act
  started.stdin.end('go\n');
  const lines = await Array.fromAsync(started.lines());

  // Assert
  assert.deepEqual(lines, ['one', 'two']);
});

test('two readers that iterate lines() at the same time each get every line, in order', async () => {
  // Arrange
  await using started = await node(
    "for (const line of ['one', 'two', 'three']) console.log(line);",
  ).start();

  // Act
  const both = await Promise.all([
    Array.fromAsync(started.lines()),
    Array.fromAsync(started.lines()),
  ]);

  // Assert
  assert.deepEqual(both, [
    ['one', 'two', 'three'],
    ['one', 'two', 'three'],
  ]);
});

test('after the ready line, lines() gives the lines before it, the ready line and the lines after it', async () => {
  // Act
  await using started = await node(
    "for (const line of ['starting', 'ready', 'after']) console.log(line);",
  ).start({ ready: { line: 'ready' } });

  // Assert
  assert.deepEqual(await Array.fromAsync(started.lines()), [
    'starting',
    'ready',
    'after',
  ]);
});

test('a first reader that starts after the process has ended gets every line, and then its iteration ends', async () => {
  // Arrange
  await using started = await node(
    "for (const line of ['one', 'two']) console.log(line);",
  ).start();
  await started.ended;

  // Act
  const lines = await Array.fromAsync(started.lines());

  // Assert
  assert.deepEqual(lines, ['one', 'two']);
});

test('lines end at \\n and at \\r\\n, also when the \\n comes more than 100 ms after the \\r; a line longer than a pipe holds stays one line, and a last line with no newline is a line', async () => {
  // Arrange
  const long = 'x'.repeat(100_000);
  // readline reads a \n that comes more than crlfDelay after its \r as a
  // second line end, and it raises any crlfDelay below 100 ms to 100 ms.
  await using started = await node(
    `process.stdout.write('one\\r');
     process.stdin.once('data', () => setTimeout(() => process.stdout.write('\\ntwo\\n' + 'x'.repeat(100000) + '\\nlast'), 150));`,
  ).start();
  for await (const line of started.lines()) if (line === 'one') break;

  // Act
  started.stdin.end('go\n');
  const lines = await Array.fromAsync(started.lines());

  // Assert
  assert.deepEqual(lines, ['one', 'two', long, 'last']);
});

test('with piped stdout and no reader, a large write of the process does not drain; a reader then gets every line, and the write drains', async (t) => {
  // Arrange
  // The timer of the process is the reference: a package that read stdout
  // without a reader would drain the 4 MB long before 300 ms.
  await using started = await node(
    `const fs = require('node:fs');
     process.stdout.write(('x'.repeat(99) + '\\n').repeat(40000), () => fs.writeSync(2, 'drained\\n'));
     setTimeout(() => fs.writeSync(2, 'waited\\n'), 300);`,
  ).start();
  await poll(
    async () => (started.stderrTail().includes('waited') ? true : undefined),
    { interval: 20, clock: globalThis, signal: t.signal },
  );
  const unread = started.stderrTail();

  // Act
  const lines = await Array.fromAsync(started.lines());

  // Assert
  await started.ended;
  assert.deepEqual(
    [unread, lines.length, started.stderrTail()],
    ['waited\n', 40_000, 'waited\ndrained\n'],
  );
});

test("with stdout 'ignore', a process that writes 2 MB of lines ends with no reader", async () => {
  // Act
  await using started = await node(
    "process.stdout.write(('x'.repeat(99) + '\\n').repeat(20000));",
  ).start({ stdout: 'ignore' });

  // Assert
  assert.deepEqual(await started.ended, { exitCode: 0 });
});

void test.each(
  [
    [100, 'all of them'],
    [16_384, 'all of them'],
    [16_385, 'all but the first'],
    [102_400, 'the last 16 384'],
  ] as const,
  ([size, kept]) =>
    test(`a process that writes ${size} characters to stderr ends with no reader, and stderrTail() gives ${kept}`, async () => {
      // Arrange
      const written = Array.from({ length: size }, (_, i) =>
        String(i % 10),
      ).join('');

      // Act
      await using started = await node(
        `process.stderr.write(Array.from({ length: ${size} }, (_, i) => String(i % 10)).join(''));`,
      ).start();

      // Assert
      assert.deepEqual(
        [await started.ended, started.stderrTail()],
        [{ exitCode: 0 }, written.slice(-16_384)],
      );
    }),
);

test('with stdin and stdout one socket, the process talks to the other end as its own', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('process-');
  await using pair = await socketPair(join(folder.path, 's'));
  await using started = await cat.start({
    stdin: pair.theirs,
    stdout: pair.theirs,
    stderr: 'ignore',
  });
  pair.theirs.destroy();

  // Act
  pair.ours.end('hello\n');
  const echoed = await text(pair.ours);

  // Assert
  assert.deepEqual([echoed, await started.ended], ['hello\n', { exitCode: 0 }]);
});

test('with stdin a socket and stdout piped, the line that the other end sends makes the start ready', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('process-');
  await using pair = await socketPair(join(folder.path, 's'));

  // Act
  const starting = cat.start({ stdin: pair.theirs, ready: { line: 'ready' } });
  pair.ours.write('ready\n');
  await using started = await starting;
  pair.theirs.destroy();
  pair.ours.end();

  // Assert
  assert.deepEqual(
    [await Array.fromAsync(started.lines()), await started.ended],
    [['ready'], { exitCode: 0 }],
  );
});

test('with stdin piped and stdout a socket, what the caller writes to stdin reaches the other end', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('process-');
  await using pair = await socketPair(join(folder.path, 's'));
  await using started = await cat.start({
    stdout: pair.theirs,
    stderr: 'ignore',
  });
  pair.theirs.destroy();

  // Act
  started.stdin.end('hello\n');

  // Assert
  assert.equal(await text(pair.ours), 'hello\n');
});

test("with stdin 'ignore', a process that reads stdin sees its end at once", async () => {
  // Act
  await using started = await cat.start({ stdin: 'ignore' });

  // Assert
  assert.deepEqual(
    [await started.ended, await Array.fromAsync(started.lines())],
    [{ exitCode: 0 }, []],
  );
});

test("with stderr 'ignore', the ProcessEndedError of a start holds no stderr also when the process writes to stderr", async () => {
  // Act
  const starting = node("process.stderr.write('dropped');").start({
    stderr: 'ignore',
    ready: { line: 'never' },
  });

  // Assert
  await assert.rejects(starting, (error) => {
    assert.ok(error instanceof ProcessEndedError);
    assert.equal(error.stderr, '');
    return true;
  });
});

test('a start with stdin and stdout piped gives a PipedProcess, by default and when the options name the pipes, and what the caller writes to its stdin reaches the process', async () => {
  // Arrange
  await using byDefault: PipedProcess = await cat.start();
  await using named: PipedProcess = await cat.start({
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'ignore',
  });

  // Act
  byDefault.stdin.end('first\n');
  named.stdin.end('second\n');

  // Assert
  assert.deepEqual(
    [
      await Array.fromAsync(byDefault.lines()),
      await Array.fromAsync(named.lines()),
    ],
    [['first'], ['second']],
  );
});

test('a start with stdin ignored or a socket gives no PipedProcess, and a ready line needs piped stdout', async () => {
  // Arrange
  // Only the type checker refuses these starts, so they start a file that ends at once.
  const ends = new Command(await programPath('true'), [], {
    clock: globalThis,
    env: {},
  });
  await using folder = await new TemporaryFiles().directory('process-');
  await using pair = await socketPair(join(folder.path, 's'));

  // Act
  // @ts-expect-error with stdin 'ignore', the process has no stdin
  await using ignored: PipedProcess = await ends.start({ stdin: 'ignore' });
  // @ts-expect-error with stdin a socket, the process has no stdin
  await using socketed: PipedProcess = await ends.start({ stdin: pair.theirs });
  // @ts-expect-error a ready line needs piped stdout, not 'ignore'
  const notPiped = ends.start({ stdout: 'ignore', ready: { line: 'never' } });
  const toSocket = ends.start({
    stdout: pair.theirs,
    // @ts-expect-error a ready line needs piped stdout, not a socket
    ready: { line: 'never' },
  });

  // Assert
  await Promise.all([
    assert.rejects(notPiped, ProcessEndedError),
    assert.rejects(toSocket, ProcessEndedError),
  ]);
  assert.deepEqual(
    [await ignored.ended, await socketed.ended],
    [{ exitCode: 0 }, { exitCode: 0 }],
  );
});

test("with stdout 'stream', stdout gives the bytes that the process wrote, also before the caller reads, with no line split", async () => {
  // Arrange: a frame of LSP, whose body ends with no newline.
  const frame = 'Content-Length: 2\r\n\r\n{}';
  await using started = await node(
    `process.stdout.write(${JSON.stringify(frame)});`,
  ).start({ stdout: 'stream' });
  await started.ended;

  // Act
  const chunks: unknown[] = await Array.fromAsync(started.stdout);

  // Assert: each chunk is bytes, not a string.
  const bytes = chunks.filter((chunk): chunk is Buffer =>
    Buffer.isBuffer(chunk),
  );
  assert.deepEqual(
    [bytes.length, Buffer.concat(bytes).toString('latin1')],
    [chunks.length, frame],
  );
});

test("with stderr 'stream', stderr gives every byte that the process wrote, past the 16 KiB of a tail", async () => {
  // Arrange
  await using started = await node(
    "process.stderr.write('x'.repeat(100_000));",
  ).start({ stderr: 'stream' });

  // Act
  const [written, end] = await Promise.all([
    buffer(started.stderr),
    started.ended,
  ]);

  // Assert
  assert.deepEqual([end, written.length], [{ exitCode: 0 }, 100_000]);
});

test("with stderr 'stream', the ProcessEndedError of a start holds no stderr, because the caller reads it", async () => {
  // Act
  const starting = node(
    "process.stderr.write('for the caller'); process.exit(3);",
  ).start({ stderr: 'stream', ready: { line: 'never' } });

  // Assert
  await assert.rejects(starting, (error) => {
    assert.ok(error instanceof ProcessEndedError);
    assert.deepEqual(
      [error.end, error.stderr, error.message],
      [
        { exitCode: 3 },
        '',
        `${process.execPath} ended (exit code 3) before it was ready`,
      ],
    );
    return true;
  });
});

const destroys = async (stream: Readable) => {
  stream.destroy();
};

const breaksOutOfItsLoop = async (stream: Readable) => {
  for await (const chunk of stream) if (String(chunk) === 'first') break;
};

void test.each(
  [
    ['destroys', destroys, 'stdout', 'stderr'],
    ['destroys', destroys, 'stderr', 'stdout'],
    ['breaks out of a loop over', breaksOutOfItsLoop, 'stdout', 'stderr'],
    ['breaks out of a loop over', breaksOutOfItsLoop, 'stderr', 'stdout'],
  ] as const,
  ([how, leave, name, other]) =>
    test(`after the caller ${how} a 'stream' ${name}, the next write of the process fails, and ended gives its own exit code`, async () => {
      // Arrange
      await using started = await writesAgainWhenTold(name).start({
        stdout: 'stream',
        stderr: 'stream',
      });

      // Act
      await leave(started[name]);
      started.stdin.end('go');

      // Assert
      const [code, end] = await Promise.all([
        text(started[other]),
        started.ended,
      ]);
      assert.match(code, /^(EPIPE|ECONNRESET)$/);
      assert.deepEqual(end, { exitCode: 141 });
    }),
);

void test.each(
  [
    ['stdout', 'stderr'],
    ['stderr', 'stdout'],
  ] as const,
  ([name, other]) =>
    test(`after the caller leaves a loop over a 'stream' ${name} with destroyOnReturn false, the process writes on`, async () => {
      // Arrange
      await using started = await writesAgainWhenTold(name).start({
        stdout: 'stream',
        stderr: 'stream',
      });

      // Act
      for await (const chunk of started[name].iterator({
        destroyOnReturn: false,
      }))
        if (String(chunk) === 'first') break;
      started.stdin.end('go');

      // Assert
      const [late, code, end] = await Promise.all([
        text(started[name]),
        text(started[other]),
        started.ended,
      ]);
      assert.deepEqual([late, code, end], ['late', '', { exitCode: 0 }]);
    }),
);

void test.each(
  [
    ['stdout', 'exec "$0"'],
    ['stderr', 'exec "$0" >&2'],
  ] as const,
  ([name, script]) =>
    test(`after the caller destroys a 'stream' ${name}, a program with the default SIGPIPE ends by it at its next write`, async () => {
      // Arrange: cat writes only what its stdin gives, so not before the destroy.
      await using started = await new Command(
        '/bin/sh',
        ['-c', script, cat.file],
        { clock: globalThis, env: {} },
      ).start({ stdout: 'stream', stderr: 'stream' });

      // Act
      started[name].destroy();
      started.stdin.end('late');

      // Assert
      assert.deepEqual(await started.ended, { signal: 'SIGPIPE' });
    }),
);

test('a started process has only the streams that its options give', () => {
  // Assert: only the type checker reads these starts, so none runs.
  const typed = async (
    command: Command,
    socket: Socket,
  ): Promise<unknown[]> => {
    const piped = await command.start();
    const streamed = await command.start({
      stdout: 'stream',
      stderr: 'stream',
    });
    const inherited = await command.start({
      stdin: 'pipe',
      stdout: 'inherit',
      stderr: 'inherit',
    });
    const ignored = await command.start({ stdin: 'ignore' });
    const socketed = await command.start({ stdin: socket });
    const ignoredStdout = await command.start({
      stdout: 'ignore',
      stderr: 'ignore',
    });
    const toSocket = await command.start({ stdout: socket });
    const stdin: Writable = inherited.stdin;
    const stdout: Readable = streamed.stdout;
    const stderr: Readable = streamed.stderr;
    const members: unknown[] = [
      stdin,
      stdout,
      stderr,
      // @ts-expect-error with stdout 'stream', the caller reads the bytes, so there are no lines
      streamed.lines,
      // @ts-expect-error with stderr 'stream', the caller reads stderr, so there is no tail
      streamed.stderrTail,
      // @ts-expect-error with stdout 'pipe', stdout gives lines, not the bytes
      piped.stdout,
      // @ts-expect-error with stderr 'pipe', stderr gives a tail, not the bytes
      piped.stderr,
      // @ts-expect-error with stdin 'ignore', the process has no stdin
      ignored.stdin,
      // @ts-expect-error with stdin a socket, the process has no stdin
      socketed.stdin,
      // @ts-expect-error with stdout 'inherit', there are no lines
      inherited.lines,
      // @ts-expect-error with stderr 'inherit', there is no tail
      inherited.stderrTail,
      // @ts-expect-error with stdout 'inherit', stdout is not the caller's to read
      inherited.stdout,
      // @ts-expect-error with stderr 'inherit', stderr is not the caller's to read
      inherited.stderr,
      // @ts-expect-error with stdout 'ignore', there are no lines
      ignoredStdout.lines,
      // @ts-expect-error with stderr 'ignore', there is no tail
      ignoredStdout.stderrTail,
      // @ts-expect-error with stdout a socket, there are no lines
      toSocket.lines,
      // @ts-expect-error a ready line needs stdout 'pipe', not 'stream'
      command.start({ stdout: 'stream', ready: { line: 'x' } }),
    ];
    return members;
  };
  assert.equal(typeof typed, 'function');
});
