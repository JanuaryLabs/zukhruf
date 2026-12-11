import assert from 'node:assert/strict';
import { AsyncResource } from 'node:async_hooks';
import { closeSync, constants, open as openFile, openSync } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import { type ServerHttp2Stream, connect, createServer } from 'node:http2';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { setImmediate } from 'node:timers/promises';

import { request } from 'undici';

import { delay } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { TcpEndpoint } from '@zukhruf/net';
import { HttpServer } from '@zukhruf/net/http';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

import { waitFor } from '../async/index.ts';
import { IdleClock, PendingWorkError } from './index.ts';

/** Arms a timer every `ms` on the clock until the signal aborts. */
function ticker(clock: IdleClock, ms: number, signal: AbortSignal): void {
  const tick = () => {
    if (!signal.aborted) clock.setTimeout(tick, ms);
  };
  clock.setTimeout(tick, ms);
}

const noFifo =
  process.platform === 'win32'
    ? 'Windows has no FIFO, and its opens do not block a thread of the pool'
    : false;

test('a 10 s wait on the clock ends at 10 s of monotonic time and of wall time after its start', async (t) => {
  // Arrange
  await using clock = new IdleClock(t, Date.parse('2026-12-11T00:00:00Z'));

  // Act
  await delay(10_000, { clock, signal: t.signal });

  // Assert
  assert.deepEqual(
    {
      monotonic: clock.performance.now(),
      wall: new Date(clock.Date.now()).toISOString(),
    },
    { monotonic: 10_000, wall: '2026-12-11T00:00:10.000Z' },
  );
});

test('the clock moves only to its next timer: a timer that starts a file write is followed by a timer 1 s later, which fires only after the write has ended', async (t) => {
  // Arrange
  await using clock = new IdleClock(t, 0);
  await using directory = await new TemporaryFiles().directory('idle-clock-');
  let written = false;
  const seen = Promise.withResolvers<{ at: number; written: boolean }>();

  // Act
  clock.setTimeout(() => {
    void writeFile(join(directory.path, 'feed'), Buffer.alloc(4 << 20)).then(
      () => {
        written = true;
      },
    );
  }, 1_000);
  clock.setTimeout(() => {
    seen.resolve({ at: clock.performance.now(), written });
  }, 2_000);

  // Assert
  assert.deepEqual(await seen.promise, { at: 2_000, written: true });
});

test('two timers due at the same instant fire one at a time, in the order they were armed, with an idle check between them', async (t) => {
  // Arrange
  await using clock = new IdleClock(t, 0);
  await using directory = await new TemporaryFiles().directory('idle-clock-');
  const fired: string[] = [];
  let written = false;
  const second = Promise.withResolvers<{ at: number; written: boolean }>();

  // Act
  clock.setTimeout(() => {
    fired.push('first');
    void writeFile(join(directory.path, 'feed'), Buffer.alloc(4 << 20)).then(
      () => {
        written = true;
      },
    );
  }, 1_000);
  clock.setTimeout(() => {
    fired.push('second');
    second.resolve({ at: clock.performance.now(), written });
  }, 1_000);

  // Assert
  assert.deepEqual(
    { ...(await second.promise), fired },
    { at: 1_000, written: true, fired: ['first', 'second'] },
  );
});

test('an async operation of a type that is not a known wait holds the clock: a 1 ms ticker does not move during any of twenty 4 MB file writes', async (t) => {
  // Arrange
  await using clock = new IdleClock(t, 0);
  await using directory = await new TemporaryFiles().directory('idle-clock-');
  const stop = new AbortController();
  ticker(clock, 1, stop.signal);
  const moved: number[] = [];

  // Act
  for (let file = 0; file < 20; file++) {
    const before = clock.performance.now();
    await writeFile(join(directory.path, `${file}`), Buffer.alloc(4 << 20));
    moved.push(clock.performance.now() - before);
  }
  // The ticker still moves the clock once the writes are done.
  await delay(10, { clock, signal: t.signal });
  stop.abort();

  // Assert
  assert.deepEqual(moved, Array<number>(20).fill(0));
});

test('an Immediate is work: a timer 1 ms after a timer that starts a chain of a hundred setImmediate turns fires only after the chain has ended', async (t) => {
  // Arrange
  await using clock = new IdleClock(t, 0);
  let turns = 0;
  const seen = Promise.withResolvers<number>();

  // Act
  clock.setTimeout(() => {
    void (async () => {
      for (let turn = 0; turn < 100; turn++) {
        await setImmediate();
        turns++;
      }
    })();
  }, 1_000);
  clock.setTimeout(() => {
    seen.resolve(turns);
  }, 1_001);

  // Assert
  assert.equal(await seen.promise, 100);
});

test('an Immediate is work: when the signal of a test aborts while its code loops on setImmediate, the diagnostic names the Immediate as what held the clock', async () => {
  // Arrange
  const signal = new AbortController();
  const diagnostics: string[] = [];
  await using _clock = new IdleClock(
    {
      signal: signal.signal,
      diagnostic: (line) => {
        diagnostics.push(line);
      },
    },
    0,
  );
  const stop = new AbortController();
  const loop = (async () => {
    while (!stop.signal.aborted) await setImmediate();
  })();
  try {
    await setImmediate();

    // Act
    signal.abort();

    // Assert
    assert.equal(diagnostics.length, 1);
    assert.match(
      diagnostics[0] ?? '',
      /^IdleClock stopped at 0 ms; held by an operation of type Immediate, pending \d+ ms(; an operation of type Immediate, pending \d+ ms)*$/,
    );
  } finally {
    stop.abort();
    await loop;
  }
});

test('a disposal waits for work that ends a turn after the code that ended it: an Immediate armed just before the disposal does not make it reject, also when a slow turn uses up the 100 ms of the drain', async (t) => {
  // Arrange
  const clock = new IdleClock(t, 0);
  const ran = setImmediate();

  // Act
  const disposed = clock[Symbol.asyncDispose]();
  // A loaded process: this turn blocks the thread for longer than the drain's 100 ms.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
  await disposed;

  // Assert
  await ran;
});

test(
  'a file close request is work: a 1 ms ticker does not move while the close of a file handle waits behind a thread pool that other code holds',
  { skip: noFifo },
  async (t) => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('idle-clock-');
    const fifo = join(directory.path, 'fifo');
    await new Command('mkfifo', [fifo], {
      env: process.env,
      clock: globalThis,
    }).run();
    const file = await open(join(directory.path, 'feed'), 'w');
    // Each open of a FIFO for reading holds a thread of libuv's pool until a
    // writer opens it. These opens start before the clock, outside its scope.
    const readers = Array.from({
      length: Number(process.env['UV_THREADPOOL_SIZE'] ?? 4),
    }).map(() => {
      const reader = Promise.withResolvers<number>();
      openFile(fifo, 'r', (error, fd) => {
        if (error === null) reader.resolve(fd);
        else reader.reject(error);
      });
      return reader.promise;
    });
    await using clock = new IdleClock(t, 0);
    const stop = new AbortController();
    ticker(clock, 1, stop.signal);
    // A real timer is a wait: the clock may move only once the close ends.
    const writer = Promise.withResolvers<number>();
    globalThis.setTimeout(() => {
      writer.resolve(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
    }, 300);

    try {
      // Act
      const before = clock.performance.now();
      await file.close();
      const moved = clock.performance.now() - before;
      stop.abort();

      // Assert
      assert.equal(moved, 0);
    } finally {
      closeSync(await writer.promise);
      for (const fd of await Promise.all(readers)) closeSync(fd);
    }
  },
);

test('a real timer is a wait, not work: the clock moves while the test polls on real time', async (t) => {
  // Arrange
  await using clock = new IdleClock(t, 0);
  let waited = false;
  void delay(5_000, { clock, signal: t.signal }).then(() => {
    waited = true;
  });

  // Act
  await waitFor(
    () => {
      assert.ok(waited);
    },
    { signal: t.signal },
  );

  // Assert
  assert.equal(clock.performance.now(), 5_000);
});

test("setSystemTime jumps the wall time and fires nothing: the monotonic time and an armed timer's due time stay", async (t) => {
  // Arrange
  await using clock = new IdleClock(t, 0);
  const fired = Promise.withResolvers<{ monotonic: number; wall: number }>();
  clock.setTimeout(() => {
    fired.resolve({
      monotonic: clock.performance.now(),
      wall: clock.Date.now(),
    });
  }, 1_000);

  // Act
  clock.setSystemTime(86_400_000);

  // Assert
  assert.deepEqual(await fired.promise, {
    monotonic: 1_000,
    wall: 86_401_000,
  });
});

test('a disposal with work in flight rejects with PendingWorkError, which lists each piece of work in the order it started', async (t) => {
  // Arrange
  const clock = new IdleClock(t, 0);
  const upload = new AsyncResource('Upload', { requireManualDestroy: true });
  const download = new AsyncResource('Download', {
    requireManualDestroy: true,
  });
  try {
    // Act
    const disposed = clock[Symbol.asyncDispose]();

    // Assert
    await assert.rejects(disposed, (error: unknown) => {
      assert.ok(error instanceof PendingWorkError);
      assert.deepEqual(
        error.pending.map(({ pendingMs: _, ...work }) => work),
        [
          { kind: 'operation', type: 'Upload' },
          { kind: 'operation', type: 'Download' },
        ],
      );
      assert.match(
        error.message,
        /^The test ended with 2 pieces of work in flight, so its IdleClock could not move:\n {2}an operation of type Upload, pending \d+ ms\n {2}an operation of type Download, pending \d+ ms$/,
      );
      return true;
    });
  } finally {
    upload.emitDestroy();
    download.emitDestroy();
  }
});

void test.each(
  [
    {
      client: 'a node:http request',
      send: (url: string) =>
        new Promise<string>((resolve, reject) => {
          get(url, (response) => {
            text(response).then(resolve, reject);
          }).on('error', reject);
        }),
    },
    {
      client: 'a fetch',
      send: async (url: string) => (await fetch(url)).text(),
    },
  ],
  ({ client, send }) =>
    test(`${client} holds the clock until its client closed it: a 100 ms ticker does not move while the body of a slow response is in flight after its headers`, async (t) => {
      // Arrange
      await using server = await new HttpServer((_request, response) => {
        response.flushHeaders();
        globalThis.setTimeout(() => {
          response.end('slow');
        }, 200);
      }).serve(new TcpEndpoint());
      await using clock = new IdleClock(t, 0);
      const stop = new AbortController();
      ticker(clock, 100, stop.signal);

      // Act
      const before = clock.performance.now();
      const body = await send(`${server.origin}/feed.xml`);
      const moved = clock.performance.now() - before;
      // The ticker moves the clock again once the request has ended.
      await delay(1_000, { clock, signal: t.signal });
      stop.abort();

      // Assert
      assert.deepEqual({ body, moved }, { body: 'slow', moved: 0 });
    }),
);

test("a request of undici's own API holds the clock until its body ends, and then lets it move: its handler, an async resource that lives until garbage collection, is a wait", async (t) => {
  // Arrange
  await using server = await new HttpServer((_request, response) => {
    response.flushHeaders();
    globalThis.setTimeout(() => {
      response.end('slow');
    }, 200);
  }).serve(new TcpEndpoint());
  await using clock = new IdleClock(t, 0);
  const stop = new AbortController();
  ticker(clock, 100, stop.signal);

  // Act
  const before = clock.performance.now();
  const response = await request(`${server.origin}/feed.xml`);
  const body = await response.body.text();
  const moved = clock.performance.now() - before;
  await delay(1_000, { clock, signal: t.signal });
  stop.abort();

  // Assert
  assert.deepEqual({ body, moved }, { body: 'slow', moved: 0 });
});

test('an HTTP/2 stream holds the clock until it closes: a 100 ms ticker does not move while a slow h2c response is in flight', async (t) => {
  // Arrange
  const server = createServer().on('stream', (stream: ServerHttp2Stream) => {
    stream.respond({ ':status': 200 });
    globalThis.setTimeout(() => {
      stream.end('slow');
    }, 200);
  });
  await using listener = await new TcpEndpoint().listen((socket) => {
    server.emit('connection', socket);
  });
  await using clock = new IdleClock(t, 0);
  const session = connect(`http://127.0.0.1:${listener.address.port}`);
  const stop = new AbortController();
  ticker(clock, 100, stop.signal);
  try {
    // Act
    const before = clock.performance.now();
    const body = await text(session.request({ ':path': '/feed.xml' }));
    const moved = clock.performance.now() - before;
    // The ticker moves the clock again once the stream has closed.
    await delay(1_000, { clock, signal: t.signal });
    stop.abort();

    // Assert
    assert.deepEqual({ body, moved }, { body: 'slow', moved: 0 });
  } finally {
    session.close();
  }
});

test(
  'a request holds only the clock of the test that sent it: over one pooled socket of fetch, a slow request of one test does not hold the clock of a concurrent test that opened the socket',
  { concurrency: true },
  async (t) => {
    // Arrange
    const answer = Promise.withResolvers<void>();
    const ports: number[] = [];
    await using server = await new HttpServer((request, response) => {
      ports.push(request.socket.remotePort ?? 0);
      if (request.url === '/fast') response.end('fast');
      else void answer.promise.then(() => response.end('slow'));
    }).serve(new TcpEndpoint());
    const opened = Promise.withResolvers<void>();
    try {
      // Act and Assert
      await Promise.all([
        t.test(
          'the test that opened the socket moves its clock while the other request is in flight',
          async (t) => {
            await using clock = new IdleClock(t, 0);
            // The socket connects in this test's context, and stays in fetch's pool.
            await (await fetch(`${server.origin}/fast`)).text();
            // The pool frees the socket a turn after the body ended.
            await setImmediate();
            opened.resolve();
            const stop = new AbortController();
            ticker(clock, 100, stop.signal);
            await delay(1_000, { clock, signal: t.signal });
            stop.abort();
            // The server answers the other test's request only now.
            answer.resolve();
            assert.equal(clock.performance.now(), 1_000);
          },
        ),
        t.test(
          'the test that sent the request does not move its clock until the request ends',
          async (t) => {
            await opened.promise;
            await using clock = new IdleClock(t, 0);
            const stop = new AbortController();
            ticker(clock, 100, stop.signal);
            const body = await (await fetch(`${server.origin}/slow`)).text();
            const moved = clock.performance.now();
            stop.abort();
            // Both requests went over the one socket that the other test opened.
            assert.deepEqual(
              { body, moved, sockets: new Set(ports).size },
              { body: 'slow', moved: 0, sockets: 1 },
            );
          },
        ),
      ]);
    } finally {
      answer.resolve();
    }
  },
);

test('a disposal with a request in flight rejects with PendingWorkError, which names the request', async (t) => {
  // Arrange
  const arrived = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  await using server = await new HttpServer((_request, response) => {
    arrived.resolve();
    void answer.promise.then(() => response.end('late'));
  }).serve(new TcpEndpoint());
  const clock = new IdleClock(t, 0);
  const response = fetch(`${server.origin}/feed.xml`);
  await arrived.promise;
  try {
    // Act
    const disposed = clock[Symbol.asyncDispose]();

    // Assert
    await assert.rejects(disposed, (error: unknown) => {
      assert.ok(error instanceof PendingWorkError);
      assert.match(
        error.message,
        new RegExp(
          `^The test ended with 1 piece of work in flight, so its IdleClock could not move:\\n {2}GET ${server.origin}/feed\\.xml, pending \\d+ ms$`,
        ),
      );
      return true;
    });
  } finally {
    answer.resolve();
    await (await response).text();
  }
});

test('a second IdleClock in a context that has an open one throws', async (t) => {
  // Arrange
  await using _clock = new IdleClock(t, 0);

  // Act and Assert
  assert.throws(() => new IdleClock(t, 0), /already has an open IdleClock/);
});

test('a test that times out reports what held its clock', async () => {
  // Arrange
  await using directory = await new TemporaryFiles().directory('idle-clock-');
  const file = join(directory.path, 'hang.test.ts');
  await writeFile(
    file,
    `
    import { AsyncResource } from 'node:async_hooks';
    import { test } from 'node:test';
    import { setTimeout as sleep } from 'node:timers/promises';
    import { IdleClock } from ${JSON.stringify(import.meta.resolve('./index.ts'))};

    test('an upload that never ends', async (t) => {
      const clock = new IdleClock(t, 0);
      new AsyncResource('Upload', { requireManualDestroy: true });
      await sleep(60_000);
    });
    `,
  );

  // Act
  const run = await new Command(
    process.execPath,
    [
      '--test',
      '--test-timeout=1000',
      '--test-force-exit',
      '--test-reporter=tap',
      file,
    ],
    // A runner that NODE_TEST_CONTEXT names a child of a test process skips its files.
    {
      env: { ...process.env, NODE_TEST_CONTEXT: undefined },
      clock: globalThis,
    },
  ).run();

  // Assert
  assert.match(
    run.stdout,
    /IdleClock stopped at 0 ms; held by an operation of type Upload, pending \d+ ms/,
    run.stdout + run.stderr,
  );
});
