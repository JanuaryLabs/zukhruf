import assert from 'node:assert/strict';
import { join } from 'node:path';

import { RefCount } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import {
  Command,
  type Coprocess,
  type NodeProcess,
  type Process,
} from './index.ts';
import { Processes, pidsOf, programPath } from './testing/processes.ts';

const index = import.meta.resolve('./index.ts');
const sleep = await programPath('sleep');
const yes = await programPath('yes');
const perl = await programPath('perl');

/**
 * A program of its own, because only its exit tells what kept it running.
 * `node(source)` in `body` is a command that runs `source` in Node.js, with a
 * grace that is short, so a stop of a helper that ignores SIGTERM is too.
 */
const program = (body: string) =>
  new Command(
    process.execPath,
    [
      // Else the program loads the dist of @zukhruf/async, which a build can
      // replace while it runs.
      '--conditions=@zukhruf/source',
      '--input-type=module',
      '-e',
      `import { Command, Coprocess, NodeCommand } from ${JSON.stringify(index)};
       import { RefCount } from '@zukhruf/async';
       const options = { clock: globalThis, env: {}, grace: 200 };
       const node = (source) => new Command(process.execPath, ['-e', source], options);
       ${body}`,
    ],
    {
      clock: globalThis,
      cwd: import.meta.dirname,
      env: process.env,
      name: 'the program',
    },
  );

/** Prints `up`, and then runs until something ends it. */
const RUNS_ON = "setInterval(() => {}, 1000); console.log('up');";

/** Prints `up` once it ignores SIGTERM, and then runs until a SIGKILL. */
const IGNORES_TERM = `process.on('SIGTERM', () => {}); ${RUNS_ON}`;

/** Prints `up`, and ends with exit code 0 when its stdin ends. */
const ENDS_WITH_ITS_STDIN =
  "process.stdin.resume().once('end', () => process.exit(0)); console.log('up');";

/** Ignores SIGTERM, as its child does. Prints `up` when both do, with both pids in the file. */
const ignoresTermWithChild = (pids: string) =>
  `process.on('SIGTERM', () => {});
   const child = require('node:child_process').spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); process.send('up')"], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
   child.once('message', () => {
     require('node:fs').writeFileSync(${JSON.stringify(pids)}, process.pid + '\\n' + child.pid + '\\n');
     console.log('up');
   });`;

/** Runs on, with a child outside its process group that runs `source` and has its stdout and stderr. */
const hasChildOutsideItsGroup = (source: string) =>
  `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(source)}], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });
   setInterval(() => {}, 1000);`;

/**
 * Runs on, with a child outside its process group that writes numbered lines
 * of 1,000 bytes to `name`: `large` of them in large writes, by default most of
 * 16 MiB, then line by line, so the last chunk before a cut is small, as one
 * that the buffers of the stream could lose. It ends at 20 MB, or when a write
 * fails because its reader is gone. On its other output it says `up`, and
 * ` cut` at such a failure.
 */
const writesFromOutsideItsGroup = (
  name: 'stdout' | 'stderr',
  large = 16_600,
) => {
  const other = name === 'stdout' ? 'stderr' : 'stdout';
  return hasChildOutsideItsGroup(
    `process.${name}.on('error', () => process.${other}.write(' cut', () => process.exit()));
     process.${other}.write('up');
     let i = 0;
     const write = () => {
       if (i === 20_000) return;
       const lines = Array.from({ length: i < ${large} ? 100 : 1 }, () => String(i++).padStart(999, '0') + '\\n');
       process.${name}.write(lines.join(''), (error) => error || setTimeout(write, 1));
     };
     write();`,
  );
};

void test.each(
  [
    [
      'with stdin, stdout and stderr piped',
      `const helper = await node(${JSON.stringify(RUNS_ON)}).start({ ready: { line: 'up' } });
       helper.unref();`,
    ],
    [
      'with stdout and stderr as byte streams',
      `const helper = await node(${JSON.stringify(RUNS_ON)}).start({ stdout: 'stream', stderr: 'stream' });
       helper.unref();`,
    ],
    [
      'that is a Node process with an IPC channel',
      `const helper = await new NodeCommand("process.on('message', () => {}); process.send({ type: 'up' });", options).start({ ready: { message: 'up' } });
       helper.process.unref();`,
    ],
    [
      'with stdin, stdout and stderr ignored',
      `const helper = await node('setInterval(() => {}, 1000);').start({ stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
       helper.unref();`,
    ],
  ] as const,
  ([name, body]) =>
    test(`a program whose only work is an unref'd process ${name} ends by itself while that process runs`, async (t) => {
      // Act
      const run = await program(body).run({ signal: t.signal });

      // Assert
      assert.deepEqual(
        { exitCode: run.exitCode, output: run.output },
        { exitCode: 0, output: '' },
      );
    }),
);

void test.each(
  [
    ['with no unref()', ''],
    ['after unref() and ref()', 'helper.unref(); helper.ref();'],
  ] as const,
  ([name, body]) =>
    test(`a program whose only work is a started process ${name} runs until that process ends`, async (t) => {
      // Arrange: an unref'd timer keeps no program running, so it ends the
      // helper only in a program that the helper keeps running.
      const parent = program(
        `const helper = await node(${JSON.stringify(ENDS_WITH_ITS_STDIN)}).start({ ready: { line: 'up' } });
         ${body}
         setTimeout(() => helper.stdin.end(), 1000).unref();
         console.log(JSON.stringify(await helper.ended));`,
      );

      // Act
      const run = await parent.run({ signal: t.signal });

      // Assert
      assert.deepEqual(
        { exitCode: run.exitCode, output: run.output },
        { exitCode: 0, output: '{"exitCode":0}\n' },
      );
    }),
);

test('after unref() and ref(), a program also runs until a child of the process, which outlives it, has closed stdout, so ended gives the end', async (t) => {
  // Arrange: a ref() of the process alone would let the program end once the
  // process has, before ended settles.
  const parent = program(
    `const helper = await new Command('/bin/sh', ['-c', ${JSON.stringify(`echo up; ${sleep} 1 & exit 3`)}], options).start({ ready: { line: 'up' } });
     helper.unref();
     helper.ref();
     console.log(JSON.stringify(await helper.ended));`,
  );

  // Act
  const run = await parent.run({ signal: t.signal });

  // Assert
  assert.deepEqual(
    { exitCode: run.exitCode, output: run.output },
    { exitCode: 0, output: '{"exitCode":3}\n' },
  );
});

void test.each(
  [
    [
      'ended',
      `const helper = await node(${JSON.stringify(RUNS_ON)}).start({ ready: { line: 'up' } });
       helper.unref();
       await helper.ended;`,
    ],
    [
      'a line',
      `const helper = await node(${JSON.stringify(RUNS_ON)}).start({ ready: { line: 'up' } });
       helper.unref();
       for await (const line of helper.lines()) if (line !== 'up') break;`,
    ],
    [
      'a message',
      `const helper = await new NodeCommand("process.on('message', () => {}); process.send({ type: 'up' });", options).start({ ready: { message: 'up' } });
       helper.process.unref();
       await helper.next('never', { signal: new AbortController().signal });`,
    ],
  ] as const,
  ([name, body]) =>
    test(`a wait for ${name} does not keep a program running after unref(): Node.js ends it with exit code 13, its code for a top-level await that can't settle`, async (t) => {
      // Arrange
      const parent = program(`${body} console.log('the wait ended');`);

      // Act
      const run = await parent.run({ signal: t.signal });

      // Assert
      assert.deepEqual(
        { exitCode: run.exitCode, stdout: run.stdout },
        { exitCode: 13, stdout: '' },
      );
    }),
);

test("a RefCount on an unref'd process keeps the program running for a request in flight, and lets it end after the reply", async (t) => {
  // Arrange: the helper answers late, and runs on after its answer.
  const answersLate = `require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => setTimeout(() => console.log(line), 1000)); console.log('"up"');`;
  const parent = program(
    `const helper = await node(${JSON.stringify(answersLate)}).start();
     const talk = new Coprocess(helper);
     await talk.receive();
     helper.unref();
     const work = new RefCount(helper);
     {
       using _request = work.hold();
       console.log(JSON.stringify(await talk.request({ asked: 1 })));
     }
     console.log('idle');`,
  );

  // Act
  const run = await parent.run({ signal: t.signal });

  // Assert
  assert.deepEqual(
    { exitCode: run.exitCode, output: run.output },
    { exitCode: 0, output: '{"asked":1}\nidle\n' },
  );
});

void test.each(
  [
    ['ends because it has no more work', '', { exitCode: 0 }],
    ['calls process.exit()', 'process.exit(0);', { exitCode: 0 }],
    [
      'is killed with SIGKILL',
      "process.kill(process.pid, 'SIGKILL');",
      { signal: 'SIGKILL' },
    ],
  ] as const,
  ([name, last, end]) =>
    test(`an unref'd process that ignores SIGTERM is gone after its parent ${name}, and so is its child`, async (t) => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('process-');
      const pids = join(folder.path, 'pids');
      const parent = program(
        `const helper = await node(${JSON.stringify(ignoresTermWithChild(pids))}).start({ ready: { line: 'up' } });
         helper.unref();
         ${last}`,
      );

      // Act
      const run = await parent.run({ signal: t.signal });

      // Assert: the helper wrote both pids before its start was ready.
      const written = await pidsOf(pids);
      using helpers = new Processes(written);
      assert.partialDeepStrictEqual(
        { ...run, pids: written.length },
        { ...end, output: '', pids: 2 },
      );
      assert.equal(await helpers.gone(t.signal), true);
    }),
);

void test.each(
  [
    ['stop()', 'const stopped = helper.stop();'],
    [
      'stop(), when the last hold of its RefCount is released during it,',
      `const work = new RefCount(helper).hold();
       const stopped = helper.stop();
       work[Symbol.dispose]();`,
    ],
    [
      'the disposal',
      'const stopped = helper[Symbol.asyncDispose]().then(() => helper.ended);',
    ],
    [
      'an abort of its signal',
      'const stopped = helper.ended; stopping.abort();',
    ],
  ] as const,
  ([name, body]) =>
    test(`${name} of an unref'd process that ignores SIGTERM keeps the program running until ended gives the end`, async (t) => {
      // Arrange
      const parent = program(
        `const stopping = new AbortController();
         const helper = await node(${JSON.stringify(IGNORES_TERM)}).start({ ready: { line: 'up' }, signal: stopping.signal });
         helper.unref();
         ${body}
         console.log(JSON.stringify(await stopped));`,
      );

      // Act
      const run = await parent.run({ signal: t.signal });

      // Assert
      assert.deepEqual(
        { exitCode: run.exitCode, output: run.output },
        { exitCode: 0, output: '{"signal":"SIGKILL"}\n' },
      );
    }),
);

void test.each(
  [
    ['stdout', 'with no unref()', ''],
    ['stdout', 'after unref()', 'helper.unref();'],
    ['stderr', 'after unref()', 'helper.unref();'],
  ] as const,
  ([name, when, body]) =>
    test(`two stops at once of a process whose 'stream' ${name} nobody reads give the end ${when}, the stream then gives what the process had written, in order and each byte once, and the program ends`, async (t) => {
      // Arrange: numbered lines, 8 MB, which is more than any pipe holds. The
      // grace is an hour, so a stop that waits it out times out here.
      const other = name === 'stdout' ? 'stderr' : 'stdout';
      const writes = `process.${name}.write(Array.from({ length: 800_000 }, (_, i) => String(i).padStart(9, '0') + '\\n').join(''));
         process.${other}.write('full');
         setInterval(() => {}, 1000);`;
      const parent = program(
        `import { once } from 'node:events';
         import { text } from 'node:stream/consumers';
         options.grace = 3_600_000;
         const helper = await node(${JSON.stringify(writes)}).start({ stdout: 'stream', stderr: 'stream' });
         await once(helper.${other}, 'data');
         ${body}
         const ends = await Promise.all([helper.stop(), helper.stop()]);
         const lines = (await text(helper.${name})).split('\\n').slice(0, -1);
         const inOrder = lines.every((line, i) => Number(line) === i);
         console.log(JSON.stringify({ ends, some: lines.length > 0, inOrder }));`,
      );

      // Act
      const run = await parent.run({ signal: t.signal });

      // Assert
      assert.deepEqual(
        { exitCode: run.exitCode, output: run.output },
        {
          exitCode: 0,
          output:
            '{"ends":[{"signal":"SIGTERM"},{"signal":"SIGTERM"}],"some":true,"inOrder":true}\n',
        },
      );
    }),
);

test("a 'stream' stdout that nobody reads gives, after a stop, every byte that the process had handed over", async (t) => {
  // Arrange: how many bytes a pipe takes with no reader depends on the system,
  // so at each message the helper writes until the pipe is full, and says how
  // many bytes it has handed over. A round that adds none, after a turn in which
  // this program could read, shows that the package reads no more. So the pipe
  // holds bytes that only the stop can read.
  const lines = `Array.from({ length: 800_000 }, (_, i) => String(i).padStart(9, '0') + '\\n').join('')`;
  const source = `const { writeSync } = require('node:fs');
     const lines = Buffer.from(${lines});
     let handed = 0;
     process.stdout; // Makes fd 1 non-blocking, so a full pipe gives EAGAIN.
     process.stdin.on('data', () => {
       try {
         while (handed < lines.length) handed += writeSync(1, lines, handed);
       } catch (error) {
         if (error.code !== 'EAGAIN') throw error;
       }
       process.stderr.write(String(handed));
     });`;
  const parent = program(
    `import { once } from 'node:events';
     import { text } from 'node:stream/consumers';
     import { setImmediate } from 'node:timers/promises';
     options.grace = 3_600_000;
     const helper = await node(${JSON.stringify(source)}).start({ stdout: 'stream', stderr: 'stream' });
     let handed = 0;
     let before;
     do {
       before = handed;
       helper.stdin.write('fill');
       handed = Number(await once(helper.stderr, 'data'));
       await setImmediate();
     } while (handed > before);
     const end = await helper.stop();
     const all = (await text(helper.stdout)) === ${lines}.slice(0, handed);
     console.log(JSON.stringify({ end, some: handed > 0, all }));`,
  );

  // Act
  const run = await parent.run({ signal: t.signal });

  // Assert
  assert.deepEqual(
    { exitCode: run.exitCode, output: run.output },
    {
      exitCode: 0,
      output: '{"end":{"signal":"SIGTERM"},"some":true,"all":true}\n',
    },
  );
});

test("a stop reads on from a 'stream' only once the program has exited and no member of the group can run on: of a child that ignores SIGTERM and writes without end until the SIGKILL, the stream holds only what the buffers do", async (t) => {
  // Arrange: the child writes once the process itself has exited, else the
  // SIGTERM could end the process first, and the stop waits for its first
  // bytes. The child could write gigabytes in the grace, and the buffers hold
  // less than 1 MB.
  const source = `(trap '' TERM; while kill -0 $$ 2>&-; do ${sleep} 0.02; done; exec ${yes}) & exit 3`;
  const parent = program(
    `import { once } from 'node:events';
     import { text } from 'node:stream/consumers';
     options.grace = 1000;
     const helper = await new Command('/bin/sh', ['-c', ${JSON.stringify(source)}], options).start({ stdout: 'stream' });
     await once(helper.stdout, 'readable');
     const end = await helper.stop();
     const { length } = await text(helper.stdout);
     console.log(JSON.stringify({ end, some: length > 0, bounded: length < 4 * 1024 * 1024 }));`,
  );

  // Act
  const run = await parent.run({ signal: t.signal });

  // Assert
  assert.deepEqual(
    { exitCode: run.exitCode, output: run.output },
    {
      exitCode: 0,
      output: '{"end":{"exitCode":3},"some":true,"bounded":true}\n',
    },
  );
});

test("a stop of a process whose child left the group and writes on gives the end, and a 'stream' that nobody reads then gives the first of the bytes, about 16 MiB, in order, and fails with an OutputCutError", async (t) => {
  // Arrange: above the limit, the package holds up to two chunks: one chunk,
  // 64 KiB, on each side of the stream.
  const parent = program(
    `import { once } from 'node:events';
     import { finished } from 'node:stream/promises';
     import { OutputCutError } from ${JSON.stringify(index)};
     import { report } from '@zukhruf/errors';
     Object.assign(options, { grace: 3_600_000, name: 'the helper' });
     const helper = await node(${JSON.stringify(writesFromOutsideItsGroup('stdout'))}).start({ stdout: 'stream', stderr: 'stream' });
     let child = '';
     helper.stderr.on('data', (chunk) => (child += chunk));
     await once(helper.stderr, 'data');
     const end = await helper.stop();
     await finished(helper.stderr);
     let read = '';
     let error;
     try {
       for await (const chunk of helper.stdout) read += chunk;
     } catch (thrown) {
       error = thrown;
     }
     const inOrder = read.split('\\n').slice(0, -1).every((line, i) => Number(line) === i);
     const over = read.length - 16 * 1024 * 1024;
     const about16MiB = over >= 0 && over <= 2 * 64 * 1024;
     const isOutputCutError = error instanceof OutputCutError;
     console.log(JSON.stringify({ end, child, inOrder, about16MiB, isOutputCutError, error, report: report(error) }));`,
  );

  // Act
  const run = await parent.run({ signal: t.signal });

  // Assert
  const message =
    'The stdout of the helper was cut after a stop: this program held 16 MiB of it that its reader had not taken';
  assert.deepEqual(
    { exitCode: run.exitCode, output: run.output },
    {
      exitCode: 0,
      output: `{"end":{"signal":"SIGTERM"},"child":"up cut","inOrder":true,"about16MiB":true,"isOutputCutError":true,"error":{"name":"OutputCutError","stream":"stdout","limit":16777216},"report":{"kind":"operational","message":"${message}"}}\n`,
    },
  );
});

void test.each(
  (
    [
      [
        "with one read() for each 'readable'",
        `stream.on('readable', () => (read += stream.read() ?? ''));
         await once(stream, 'end');`,
      ],
      [
        "with one read() for each 'readable', of a stream with an encoding,",
        `stream.setEncoding('utf8');
         stream.on('readable', () => (read += stream.read() ?? ''));
         await once(stream, 'end');`,
      ],
      [
        "with read(n) until it gives null, for each 'readable',",
        `stream.on('readable', () => {
           let frame;
           while ((frame = stream.read(1000)) !== null) read += frame;
         });
         await once(stream, 'end');`,
      ],
      [
        'in a pipeline to a slow destination',
        `await pipeline(stream, new Writable({
           write(chunk, _encoding, done) {
             read += chunk;
             setImmediate(done);
           },
         }));`,
      ],
    ] as const
  ).flatMap(([name, reads]) =>
    ([1000, 1_000_000] as const).map((bytes) => [name, reads, bytes] as const),
  ),
  ([name, reads, bytes]) =>
    test(`a caller that reads a 'stream' ${name} gets all ${bytes} bytes of a process that ends by itself, and then the end`, async (t) => {
      // Arrange: numbered lines of 10 bytes, in one write.
      const lines = `Array.from({ length: ${bytes / 10} }, (_, i) => String(i).padStart(9, '0') + '\\n').join('')`;
      const parent = program(
        `import { once } from 'node:events';
         import { Writable } from 'node:stream';
         import { pipeline } from 'node:stream/promises';
         const helper = await node(${JSON.stringify(`process.stdout.write(${lines});`)}).start({ stdout: 'stream' });
         const stream = helper.stdout;
         let read = '';
         ${reads}
         console.log(JSON.stringify({ all: read === ${lines}, end: await helper.ended }));`,
      );

      // Act
      const run = await parent.run({ signal: t.signal });

      // Assert
      assert.deepEqual(
        { exitCode: run.exitCode, output: run.output },
        { exitCode: 0, output: '{"all":true,"end":{"exitCode":0}}\n' },
      );
    }),
);

void test.each(
  [
    [
      'in a loop',
      'stdout',
      `for await (const chunk of stream) {
         read += chunk;
         await cut.promise;
       }`,
      'read.length === given',
      '',
    ],
    [
      'in a pipeline, which destroys its destination,',
      'stderr',
      `const slow = new Writable({
         write(chunk, _encoding, done) {
           read += chunk;
           cut.promise.then(() => done());
         },
         destroy(error, done) {
           seen = 'destroyed';
           done(error);
         },
       });
       await pipeline(stream, slow);`,
      // The destination drops what it has not written.
      'read.length >= 16 * 1024 * 1024',
      'destroyed',
    ],
    [
      "with a 'data' listener, which sees 'error' and no 'end',",
      'stdout',
      `stream.once('data', () => {
         stream.pause();
         cut.promise.then(() => stream.resume());
       });
       stream.on('data', (chunk) => (read += chunk));
       stream.on('end', () => (seen = 'end'));
       await closed();`,
      'read.length === given',
      '',
    ],
    [
      "with one read() for each 'readable'",
      'stdout',
      // Without an encoding, Node.js gives this caller no event for a second
      // chunk that it already holds, also for a plain PassThrough.
      `await cut.promise;
       stream.setEncoding('utf8');
       stream.on('readable', () => (read += stream.read() ?? ''));
       await closed();`,
      'read.length === given',
      '',
    ],
    [
      'with read(n) for one large frame, then in a loop with other work between its chunks,',
      'stdout',
      `const first = Promise.withResolvers();
       const takeOne = () => {
         const frame = stream.read(200_000);
         if (frame === null) return;
         stream.off('readable', takeOne);
         first.resolve(frame);
       };
       stream.on('readable', takeOne);
       read += await first.promise;
       await cut.promise;
       for await (const chunk of stream) {
         read += chunk;
         await setImmediate();
       }`,
      'read.length === given',
      '',
    ],
    [
      'with read(n), and waits for a frame of which the cut left only a part,',
      'stdout',
      `await cut.promise;
       stream.on('readable', () => {
         let frame;
         while ((frame = stream.read(3_000_000)) !== null) read += frame;
       });
       await closed();`,
      'read.length === given - (given % 3_000_000)',
      '',
    ],
  ] as const,
  ([name, output, reads, gets, seen]) =>
    test(`a caller that reads a 'stream' ${name} more slowly than a child outside the group writes gets the bytes held at a stop, in order, and then an OutputCutError that names ${output}`, async (t) => {
      // Arrange: the reader waits until the child was cut, so it is the slower
      // one at any load. `given` is what the package took from the child, as
      // the socket of the child counts it.
      const other = output === 'stdout' ? 'stderr' : 'stdout';
      const parent = program(
        `import { subscribe } from 'node:diagnostics_channel';
         import { once } from 'node:events';
         import { Writable } from 'node:stream';
         import { finished, pipeline } from 'node:stream/promises';
         import { setImmediate } from 'node:timers/promises';
         options.grace = 3_600_000;
         let spawned;
         subscribe('child_process', (message) => (spawned = message.process));
         const helper = await node(${JSON.stringify(writesFromOutsideItsGroup(output))}).start({ stdout: 'stream', stderr: 'stream' });
         const stream = helper.${output};
         const closed = () => new Promise((close, error) => stream.on('error', error).on('close', close));
         const cut = Promise.withResolvers();
         let seen = '';
         let read = '';
         const readAll = async () => {
           ${reads}
         };
         const reading = readAll().then(() => 'an ordinary end', (error) => [error.name, error.stream]);
         await once(helper.${other}, 'data');
         const end = await helper.stop();
         await finished(helper.${other});
         cut.resolve();
         const last = await reading;
         const inOrder = read.split('\\n').slice(0, -1).every((line, i) => Number(line) === i);
         const given = spawned.${output}.bytesRead;
         const allHeld = given >= 16 * 1024 * 1024 && ${gets};
         console.log(JSON.stringify({ end, last, inOrder, allHeld, seen }));`,
      );

      // Act
      const run = await parent.run({ signal: t.signal });

      // Assert
      assert.deepEqual(
        { exitCode: run.exitCode, output: run.output },
        {
          exitCode: 0,
          output: `{"end":{"signal":"SIGTERM"},"last":["OutputCutError","${output}"],"inOrder":true,"allHeld":true,"seen":"${seen}"}\n`,
        },
      );
    }),
);

void test.each(
  [
    [
      "with one read() for each 'readable'",
      `stream.on('readable', () => (read += stream.read() ?? ''));
       await once(stream, 'end');`,
    ],
    [
      "in a loop on once(stream, 'readable') with one read()",
      `for (;;) {
         await once(stream, 'readable');
         read += stream.read() ?? '';
       }`,
    ],
  ] as const,
  ([name, reads]) =>
    test(`a caller that reads a 'stream' with an encoding ${name} after a cut gets the bytes held and then an OutputCutError, also when a child outside the group wrote only large chunks`, async (t) => {
      // Arrange: how the socket splits the bytes decides whether the last read
      // comes while the stream still counts the write of its chunk. About every
      // second round does.
      const rounds = 6;
      const parent = program(
        `import { subscribe } from 'node:diagnostics_channel';
         import { once } from 'node:events';
         import { finished } from 'node:stream/promises';
         options.grace = 3_600_000;
         let spawned;
         subscribe('child_process', (message) => (spawned = message.process));
         for (let round = 0; round < ${rounds}; round++) {
           const helper = await node(${JSON.stringify(writesFromOutsideItsGroup('stdout', 20_000))}).start({ stdout: 'stream', stderr: 'stream' });
           await once(helper.stderr, 'data');
           await helper.stop();
           await finished(helper.stderr);
           const stream = helper.stdout.setEncoding('utf8');
           let read = '';
           const readAll = async () => {
             ${reads}
           };
           const last = await readAll().then(() => 'an ordinary end', (error) => error.name);
           const inOrder = read.split('\\n').slice(0, -1).every((line, i) => Number(line) === i);
           const given = spawned.stdout.bytesRead;
           console.log(JSON.stringify({ last, inOrder, allHeld: given >= 16 * 1024 * 1024 && read.length === given }));
         }`,
      );

      // Act
      const run = await parent.run({ signal: t.signal });

      // Assert
      assert.deepEqual(
        { exitCode: run.exitCode, output: run.output },
        {
          exitCode: 0,
          output:
            '{"last":"OutputCutError","inOrder":true,"allHeld":true}\n'.repeat(
              rounds,
            ),
        },
      );
    }),
);

test("a caller that asks a 'stream' for one frame larger than the limit, with read(n), gets it from a child outside the group, and then the end", async (t) => {
  // Arrange: the frame is all that the child writes.
  const parent = program(
    `import { once } from 'node:events';
     options.grace = 3_600_000;
     const helper = await node(${JSON.stringify(writesFromOutsideItsGroup('stdout'))}).start({ stdout: 'stream', stderr: 'stream' });
     const frames = [];
     helper.stdout.on('readable', () => {
       const frame = helper.stdout.read(20_000_000);
       if (frame) frames.push(frame.length);
     });
     const read = once(helper.stdout, 'end');
     await once(helper.stderr, 'data');
     const end = await helper.stop();
     await read;
     console.log(JSON.stringify({ end, frames }));`,
  );

  // Act
  const run = await parent.run({ signal: t.signal });

  // Assert
  assert.deepEqual(
    { exitCode: run.exitCode, output: run.output },
    {
      exitCode: 0,
      output: '{"end":{"signal":"SIGTERM"},"frames":[20000000]}\n',
    },
  );
});

test("a program that never reads a 'stream', and has no 'error' listener on it, runs on after a disposal that cut it", async (t) => {
  // Arrange: the child says that it was cut before the program goes on.
  const parent = program(
    `import { once } from 'node:events';
     import { finished } from 'node:stream/promises';
     options.grace = 3_600_000;
     let child = '';
     let said;
     {
       await using helper = await node(${JSON.stringify(writesFromOutsideItsGroup('stdout'))}).start({ stdout: 'stream', stderr: 'stream' });
       helper.stderr.on('data', (chunk) => (child += chunk));
       await once(helper.stderr, 'data');
       said = finished(helper.stderr);
     }
     await said;
     setTimeout(() => console.log(child, 'and the program runs on'), 100);`,
  );

  // Act
  const run = await parent.run({ signal: t.signal });

  // Assert
  assert.deepEqual(
    { exitCode: run.exitCode, output: run.output },
    { exitCode: 0, output: 'up cut and the program runs on\n' },
  );
});

test("a stop that a caller awaits in the body of its loop over a 'stream' gives the end while a child outside the group writes on", async (t) => {
  // Arrange: a loop that waits in its body is attached to the stream and reads
  // nothing, so a stop that waited for this reader would never settle.
  const parent = program(
    `options.grace = 3_600_000;
     const helper = await node(${JSON.stringify(writesFromOutsideItsGroup('stdout'))}).start({ stdout: 'stream', stderr: 'ignore' });
     for await (const _chunk of helper.stdout) {
       console.log(JSON.stringify(await helper.stop()));
       break;
     }
     console.log('left the loop');`,
  );

  // Act
  const run = await parent.run({ signal: t.signal });

  // Assert
  assert.deepEqual(
    { exitCode: run.exitCode, output: run.output },
    { exitCode: 0, output: '{"signal":"SIGTERM"}\nleft the loop\n' },
  );
});

test("a caller that keeps up with a 'stream' gets every byte that a child outside the group writes after the group is gone, also past the limit", async (t) => {
  // Arrange: numbered lines of 1,000 bytes, 40 MB, once no process of the
  // group is left.
  const source = hasChildOutsideItsGroup(
    `const group = process.ppid;
     process.stderr.write('up');
     let i = 0;
     const write = () => {
       if (i < 40_000) process.stdout.write(Array.from({ length: 100 }, () => String(i++).padStart(999, '0') + '\\n').join(''), write);
     };
     const gone = setInterval(() => {
       try {
         process.kill(-group, 0);
         return;
       } catch {}
       clearInterval(gone);
       write();
     }, 20);`,
  );
  const parent = program(
    `import { once } from 'node:events';
     import { text } from 'node:stream/consumers';
     options.grace = 3_600_000;
     const helper = await node(${JSON.stringify(source)}).start({ stdout: 'stream', stderr: 'stream' });
     const reading = text(helper.stdout);
     await once(helper.stderr, 'data');
     const end = await helper.stop();
     const read = await reading;
     const inOrder = read.split('\\n').slice(0, -1).every((line, i) => Number(line) === i);
     console.log(JSON.stringify({ end, bytes: read.length, inOrder }));`,
  );

  // Act
  const run = await parent.run({ signal: t.signal });

  // Assert
  assert.deepEqual(
    { exitCode: run.exitCode, output: run.output },
    {
      exitCode: 0,
      output: '{"end":{"signal":"SIGTERM"},"bytes":40000000,"inOrder":true}\n',
    },
  );
});

test("a program that left a readline loop over a 'stream', with no 'error' listener on it, runs on after a stop that closed it, and the stream gives an ordinary end", async (t) => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('process-');
  const pids = join(folder.path, 'pids');
  const source = `const child = require('node:child_process').spawn(${JSON.stringify(sleep)}, ['60'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });
     require('node:fs').writeFileSync(${JSON.stringify(pids)}, child.pid + '\\n');
     ${RUNS_ON}`;
  const parent = program(
    `import { createInterface } from 'node:readline';
     import { finished } from 'node:stream/promises';
     const helper = await node(${JSON.stringify(source)}).start({ stdout: 'stream' });
     for await (const line of createInterface({ input: helper.stdout })) if (line === 'up') break;
     const end = await helper.stop();
     await finished(helper.stdout.resume());
     console.log(JSON.stringify({ end }), 'and the program runs on');`,
  );

  // Act
  const run = await parent.run({ signal: t.signal });

  // Assert
  using _child = new Processes(await pidsOf(pids));
  assert.deepEqual(
    { exitCode: run.exitCode, output: run.output },
    {
      exitCode: 0,
      output: '{"end":{"signal":"SIGTERM"}} and the program runs on\n',
    },
  );
});

test("a stop of a process with a 'stream' stdout whose caller works on each chunk gives the end while a child outside the group writes to it without end, and the caller gets an ordinary end", async (t) => {
  // Arrange: the child starts `yes` once no process of the group is left, so
  // its lines come after the exit. It writes until its write fails. The
  // work on a chunk gives it the time to fill the pipe again, so it is
  // never empty.
  const source = hasChildOutsideItsGroup(
    `const group = process.ppid;
     process.stderr.write('up');
     const gone = setInterval(() => {
       try {
         process.kill(-group, 0);
         return;
       } catch {}
       clearInterval(gone);
       require('node:child_process').spawn(${JSON.stringify(yes)}, ['late'.padEnd(39)], { stdio: ['ignore', 'inherit', 'ignore'] });
     }, 20);`,
  );
  const parent = program(
    `import { finished } from 'node:stream/promises';
     import { setTimeout } from 'node:timers/promises';
     let late = 0;
     const helper = await node(${JSON.stringify(source)}).start({ stdout: 'stream' });
     const cell = new Int32Array(new SharedArrayBuffer(4));
     helper.stdout.on('data', () => {
       late++;
       Atomics.wait(cell, 0, 0, 2);
     });
     while (helper.stderrTail() !== 'up') await setTimeout(5);
     const end = await helper.stop();
     await finished(helper.stdout);
     console.log(JSON.stringify({ end, some: late > 0 }));`,
  );

  // Act
  const run = await parent.run({ signal: t.signal });

  // Assert
  assert.deepEqual(
    { exitCode: run.exitCode, output: run.output },
    { exitCode: 0, output: '{"end":{"signal":"SIGTERM"},"some":true}\n' },
  );
});

void test.each(
  [
    ['after a stop', 'const end = await helper.stop();'],
    [
      'between the exit and a stop',
      `helper.signal('SIGTERM');
       while (!helper.stderrTail().includes('full')) await setTimeout(5);
       const end = await helper.stop();`,
    ],
  ] as const,
  ([when, stop]) =>
    test(`a lines() that waits for a line fails with an OutputCutError at 16 MiB when a child outside the group writes a line with no end ${when}`, async (t) => {
      // Arrange: once no process of the group is left, the child writes 24 MB,
      // and `full` to stderr when stdout took the 16 MiB. A lines() that waited
      // on would end the program with exit code 13.
      const source = hasChildOutsideItsGroup(
        `const group = process.ppid;
         process.stderr.write('up');
         let i = 0;
         const write = () => {
           if (i === 168) process.stderr.write('full');
           if (i++ === 240) process.exit();
           process.stdout.write('x'.repeat(100_000), write);
         };
         const gone = setInterval(() => {
           try {
             process.kill(-group, 0);
             return;
           } catch {}
           clearInterval(gone);
           process.stdout.on('error', () => process.exit());
           write();
         }, 20);`,
      );
      const parent = program(
        `import { setTimeout } from 'node:timers/promises';
         options.grace = 3_600_000;
         const helper = await node(${JSON.stringify(source)}).start();
         const lengths = [];
         const reading = (async () => {
           for await (const line of helper.lines()) lengths.push(line.length);
         })().catch((error) => error.name);
         while (helper.stderrTail() !== 'up') await setTimeout(5);
         ${stop}
         console.log(JSON.stringify({ end, failed: await reading, lengths }));`,
      );

      // Act
      const run = await parent.run({ signal: t.signal });

      // Assert
      assert.deepEqual(
        { exitCode: run.exitCode, output: run.output },
        {
          exitCode: 0,
          output:
            '{"end":{"signal":"SIGTERM"},"failed":"OutputCutError","lengths":[]}\n',
        },
      );
    }),
);

test('a lines() that waits for a last line with no end gets it when a child outside the group closes a piped stdout just past 16 MiB, with no stop', async (t) => {
  // Arrange: the 4 KiB past the limit fit in the buffers, so the child ends. A
  // lines() that waited on would end the program with exit code 13.
  const source = hasChildOutsideItsGroup(
    `const group = process.ppid;
     process.stderr.write('up');
     const gone = setInterval(() => {
       try {
         process.kill(-group, 0);
         return;
       } catch {}
       clearInterval(gone);
       process.stdout.write('x'.repeat(16 * 1024 * 1024 + 4096), () => process.exit());
     }, 20);`,
  );
  const parent = program(
    `import { setTimeout } from 'node:timers/promises';
     const helper = await node(${JSON.stringify(source)}).start();
     const reading = Array.fromAsync(helper.lines());
     while (helper.stderrTail() !== 'up') await setTimeout(5);
     helper.signal('SIGTERM');
     const end = await helper.ended;
     const lines = await reading;
     console.log(JSON.stringify({ end, lengths: lines.map((line) => line.length) }));`,
  );

  // Act
  const run = await parent.run({ signal: t.signal });

  // Assert
  assert.deepEqual(
    { exitCode: run.exitCode, output: run.output },
    {
      exitCode: 0,
      output: '{"end":{"signal":"SIGTERM"},"lengths":[16781312]}\n',
    },
  );
});

/**
 * A Perl process that raises the buffer of its stdout to what the system allows
 * and fills it with up to 4 MB, more than Node.js reads in one turn of its
 * event loop. Its child leaves the group and holds stdout. It writes the number
 * of bytes that the buffer took, and the pid of the child, to stderr.
 */
const FILLS_A_LARGE_BUFFER = String.raw`
use Socket; use POSIX; use IO::Handle;
my $child = fork // die;
if ($child == 0) { POSIX::setsid(); exec $ARGV[0], '60' }
setsockopt STDOUT, SOL_SOCKET, SO_SNDBUF, pack('l', 8 << 20);
STDOUT->blocking(0);
my $all = ('x' x 99 . "\n") x 40_000 . 'last'; my $n = 0;
while (my $written = syswrite STDOUT, $all, length($all) - $n, $n) { $n += $written }
syswrite STDERR, "$n $child\n";
sleep 1000;`;

void test.each(
  [
    [
      'lines() gives',
      'const helper = await command.start();',
      "(await Array.fromAsync(helper.lines())).join('\\n')",
    ],
    [
      "the 'stream' stdout gives",
      "const helper = await command.start({ stdout: 'stream' });",
      'await text(helper.stdout)',
    ],
  ] as const,
  ([gives, start, read]) =>
    test(`after a stop with a grace of 0 by a program that is busy, while a child outside the group holds stdout, ${gives} every byte that the group had handed over, also a last line with no newline`, async (t) => {
      // Arrange: the program blocks its event loop, so the grace is over before
      // it has read the buffer: in more than half of the rounds.
      const rounds = 5;
      const parent = program(
        `import { text } from 'node:stream/consumers';
         import { setTimeout } from 'node:timers/promises';
         const command = new Command(${JSON.stringify(perl)}, ['-e', ${JSON.stringify(FILLS_A_LARGE_BUFFER)}, ${JSON.stringify(sleep)}], { ...options, grace: 0 });
         const all = ('x'.repeat(99) + '\\n').repeat(40_000) + 'last';
         const cell = new Int32Array(new SharedArrayBuffer(4));
         for (let round = 0; round < ${rounds}; round++) {
           ${start}
           while (!helper.stderrTail().endsWith('\\n')) await setTimeout(5);
           const [bytes, child] = helper.stderrTail().split(' ').map(Number);
           const busy = setInterval(() => Atomics.wait(cell, 0, 0, 20), 1);
           await helper.stop();
           clearInterval(busy);
           process.kill(child, 'SIGKILL');
           const read = ${read};
           console.log(JSON.stringify({ some: bytes > 0, all: read === all.slice(0, bytes) }));
         }`,
      );

      // Act
      const run = await parent.run({ signal: t.signal });

      // Assert
      assert.deepEqual(
        { exitCode: run.exitCode, output: run.output },
        { exitCode: 0, output: '{"some":true,"all":true}\n'.repeat(rounds) },
      );
    }),
);

void test.each(
  [
    [
      'leaves its loop at a chunk',
      "for await (const chunk of helper.stdout) if (String(chunk).includes('late')) break;",
    ],
    [
      'destroys it at a chunk',
      "helper.stdout.once('data', () => helper.stdout.destroy());",
    ],
  ] as const,
  ([name, leaves]) =>
    test(`a stop gives the end when the reader of a 'stream' ${name} of a child that left the group, during the stop, and the next write of the child fails`, async (t) => {
      // Arrange: the child writes once no process of the group is left. Its 20
      // MB are more than the buffers hold, so it can write them all only when
      // this program reads on after its reader has left.
      const source = hasChildOutsideItsGroup(
        `const group = process.ppid;
         process.stdout.on('error', () => process.stderr.write(' failed'));
         process.stderr.write('up');
         let left = 200;
         const write = () => {
           if (left-- === 0) process.stderr.write(' wrote on');
           else process.stdout.write('late'.repeat(25_000), (error) => error || write());
         };
         const gone = setInterval(() => {
           try {
             process.kill(-group, 0);
             return;
           } catch {}
           clearInterval(gone);
           write();
         }, 20);`,
      );
      const parent = program(
        `import { once } from 'node:events';
         import { finished } from 'node:stream/promises';
         options.grace = 3_600_000;
         const helper = await node(${JSON.stringify(source)}).start({ stdout: 'stream', stderr: 'stream' });
         let child = '';
         helper.stderr.on('data', (chunk) => (child += chunk));
         await once(helper.stderr, 'data');
         const stopped = helper.stop();
         ${leaves}
         const end = await stopped;
         await finished(helper.stderr);
         console.log(JSON.stringify({ end, child }));`,
      );

      // Act
      const run = await parent.run({ signal: t.signal });

      // Assert
      assert.deepEqual(
        { exitCode: run.exitCode, output: run.output },
        {
          exitCode: 0,
          output: '{"end":{"signal":"SIGTERM"},"child":"up failed"}\n',
        },
      );
    }),
);

void test.each(
  [
    ['stdout', 'stderr'],
    ['stderr', 'stdout'],
  ] as const,
  ([name, other]) =>
    test(`a stop after the caller destroyed a 'stream' ${name} gives the end, also when a child outside the group writes to it without end`, async (t) => {
      // Arrange
      const source = hasChildOutsideItsGroup(
        `process.${name}.on('error', () => process.${other}.write(' failed'));
         process.${other}.write('up');
         const write = () => process.${name}.write('x'.repeat(100_000), (error) => error || write());
         write();`,
      );
      const parent = program(
        `import { once } from 'node:events';
         import { finished } from 'node:stream/promises';
         options.grace = 3_600_000;
         const helper = await node(${JSON.stringify(source)}).start({ stdout: 'stream', stderr: 'stream' });
         let child = '';
         helper.${other}.on('data', (chunk) => (child += chunk));
         await once(helper.${other}, 'data');
         helper.${name}.destroy();
         const end = await helper.stop();
         await finished(helper.${other});
         console.log(JSON.stringify({ end, child }));`,
      );

      // Act
      const run = await parent.run({ signal: t.signal });

      // Assert
      assert.deepEqual(
        { exitCode: run.exitCode, output: run.output },
        {
          exitCode: 0,
          output: '{"end":{"signal":"SIGTERM"},"child":"up failed"}\n',
        },
      );
    }),
);

test("many stops of a process with a 'stream' output give no warning", async (t) => {
  // Arrange: Node.js warns of the eleventh listener of one event.
  const parent = program(
    `process.on('warning', (warning) => console.log(warning.name));
     const helper = await node(${JSON.stringify(RUNS_ON)}).start({ stdout: 'stream' });
     const ends = await Promise.all(Array.from({ length: 12 }, () => helper.stop()));
     console.log(JSON.stringify([ends.length, ends.at(-1)]));`,
  );

  // Act
  const run = await parent.run({ signal: t.signal });

  // Assert
  assert.deepEqual(
    { exitCode: run.exitCode, stdout: run.stdout },
    { exitCode: 0, stdout: '[12,{"signal":"SIGTERM"}]\n' },
  );
});

void test.each(
  [
    [
      'the close of its stdin',
      RUNS_ON,
      "helper.stdin.end(); await once(helper.stdin, 'close');",
      '',
    ],
    [
      'its end',
      ENDS_WITH_ITS_STDIN,
      'helper.stdin.end(); await helper.ended;',
      'helper.ref();',
    ],
  ] as const,
  ([name, source, arrive, last]) =>
    test(`ref() and unref() of a process after ${name}, many times, give no warning and leave the program free to end`, async (t) => {
      // Arrange: Node.js warns of the eleventh listener of one event.
      const parent = program(
        `import { once } from 'node:events';
         process.on('warning', (warning) => console.log(warning.name));
         const helper = await node(${JSON.stringify(source)}).start({ ready: { line: 'up' } });
         ${arrive}
         for (let time = 0; time < 12; time++) {
           helper.ref();
           helper.unref();
         }
         ${last}`,
      );

      // Act
      const run = await parent.run({ signal: t.signal });

      // Assert
      assert.deepEqual(
        { exitCode: run.exitCode, stdout: run.stdout },
        { exitCode: 0, stdout: '' },
      );
    }),
);

test('(types) every started process, whatever its stdio, is a handle that a RefCount takes', () => {
  // Assert: only the type checker reads these, so nothing starts.
  const typed = async (
    command: Command,
    any: Process,
    talk: Coprocess,
    held: NodeProcess,
  ): Promise<RefCount[]> => {
    const helper = await command.start();
    helper.unref();
    const work = new RefCount(helper);
    using _request = work.hold();
    const silent = await command.start({ stdin: 'ignore', stdout: 'ignore' });
    return [
      work,
      new RefCount(silent),
      new RefCount(any),
      new RefCount(talk.process),
      new RefCount(held.process),
    ];
  };
  assert.equal(typeof typed, 'function');
});
