import assert from 'node:assert/strict';
import { constants } from 'node:buffer';
import { once } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';

import { test } from '@zukhruf/parameterized-test';

import { JsonLinesDecoder } from './index.ts';

async function decoded(chunks: (string | Uint8Array)[]): Promise<unknown[]> {
  return Array.fromAsync(
    ReadableStream.from(chunks).pipeThrough(new JsonLinesDecoder()),
  );
}

// Lets the streams move every chunk they can move: a Web stream passes a
// chunk on in microtasks, which all run before the next turn of the event
// loop.
async function settled(): Promise<void> {
  await setImmediate();
}

void test('a complete line gives its value while the source is still open', async () => {
  const source = new PassThrough();
  const reader = Readable.toWeb(source)
    .pipeThrough(new JsonLinesDecoder())
    .getReader();

  source.write('{"a":1}\n{"b":');
  const first = await Promise.race([
    reader.read(),
    settled().then(() => 'no value after the streams settled'),
  ]);
  source.end('2}\n');
  const second = await reader.read();
  const end = await reader.read();

  assert.deepEqual(first, { done: false, value: { a: 1 } });
  assert.deepEqual(second, { done: false, value: { b: 2 } });
  assert.equal(end.done, true);
});

const utf8 = new TextEncoder().encode('{"s":"é😀"}\n');

void test.each(
  [
    {
      name: 'a line cut between two chunks',
      chunks: ['{"a":', '1', '}\n{"b"', ':2}\n'],
      values: [{ a: 1 }, { b: 2 }],
    },
    {
      name: 'a two-byte UTF-8 character cut between two chunks',
      chunks: [utf8.subarray(0, 7), utf8.subarray(7)],
      values: [{ s: 'é😀' }],
    },
    {
      name: 'every byte of a four-byte UTF-8 character in its own chunk',
      chunks: Array.from(utf8, (byte) => Uint8Array.of(byte)),
      values: [{ s: 'é😀' }],
    },
    {
      name: 'a UTF-8 character cut in the chunk that ends the line before it',
      chunks: [
        Buffer.concat([Buffer.from('1\n'), utf8.subarray(0, 7)]),
        utf8.subarray(7),
      ],
      values: [1, { s: 'é😀' }],
    },
    {
      name: 'a \\r\\n cut between its two characters',
      chunks: ['{"a":1}\r', '\n{"b":2}\r', '\n'],
      values: [{ a: 1 }, { b: 2 }],
    },
    {
      name: 'a line of a thousand chunks between two short lines',
      chunks: ['1\n"', ...Array.from({ length: 1000 }, () => 'x'), '"\n2\n'],
      values: [1, 'x'.repeat(1000), 2],
    },
    {
      name: 'a line that ends in a chunk with two more lines and a part of a third',
      chunks: ['{"a":', '1}\n{"b":2}\n{"c":3}\n{"d"', ':4}\n'],
      values: [{ a: 1 }, { b: 2 }, { c: 3 }, { d: 4 }],
    },
  ],
  ({ name, chunks, values }) =>
    test(`${name}: the part waits for the next chunk`, async () => {
      const actual = await decoded(chunks);

      assert.deepEqual(actual, values);
    }),
);

void test.each(
  [
    { name: 'an empty line', text: '1\n\n2\n' },
    { name: 'a line of only spaces and tabs', text: '1\n \t \n2\n' },
    { name: 'an empty line at the end of the stream', text: '1\n2\n\n' },
  ],
  ({ name, text }) =>
    test(`${name} gives no value`, async () => {
      const values = await decoded([text]);

      assert.deepEqual(values, [1, 2]);
    }),
);

// Measured for each character of this line: about 6 to 14 bytes on this code,
// about 1,020 on a decoder that searches the pending text at each chunk.
//
// V8 counts the allocated bytes of a whole thread, and the tests of this file
// run at the same time in one thread, so the line decodes in its own thread.
void test('the memory that a long line in many chunks allocates grows with its length, not with its square', async () => {
  const text = 'x'.repeat(1024 * 2000);
  const script = `
import { getHeapStatistics } from 'node:v8';
import { parentPort } from 'node:worker_threads';
import { JsonLinesDecoder } from ${JSON.stringify(import.meta.resolve('./index.ts'))};
const chunk = 'x'.repeat(1024);
const chunks = ['"', ...Array.from({ length: 2000 }, () => chunk), '"\\n'];
const before = getHeapStatistics().total_allocated_bytes;
const values = await Array.fromAsync(
  ReadableStream.from(chunks).pipeThrough(new JsonLinesDecoder()),
);
const allocated = getHeapStatistics().total_allocated_bytes - before;
parentPort.postMessage({ values, allocated });
`;

  await using worker = new Worker(script, { eval: true });
  const messages: { values: unknown[]; allocated: number }[] = [];
  worker.on('message', (message: { values: unknown[]; allocated: number }) => {
    messages.push(message);
  });
  const exit: unknown[] = await once(worker, 'exit');

  assert.deepEqual(exit, [0]);
  const [message] = messages;
  assert.ok(message, 'the thread ended with no message');
  assert.deepEqual(message.values, [text]);
  assert.ok(
    message.allocated < 100 * text.length,
    `${message.allocated} bytes for a line of ${text.length} characters`,
  );
});

void test('a line as long as the longest string of V8 and a short line after it in its last chunk give both values (the test takes about 1.2 GB of memory)', async () => {
  // JSON allows spaces after a value, so the long line gives a small value.
  const spaces = Buffer.alloc(64 * 1024 * 1024, ' ');
  const room = constants.MAX_STRING_LENGTH - '1'.length;
  const chunks = [
    '1',
    ...Array.from({ length: Math.floor(room / spaces.length) }, () => spaces),
    Buffer.concat([
      spaces.subarray(0, room % spaces.length),
      Buffer.from('\n2\n'),
    ]),
  ];

  const values = await decoded(chunks);

  assert.deepEqual(values, [1, 2]);
});

void test('a line of 60 MB in 64 KB chunks and a short line after it decode in a thread whose heap holds at most 130 MB (the test takes about 0.3 GB of memory)', async () => {
  const script = `
import { parentPort } from 'node:worker_threads';
import { JsonLinesDecoder } from ${JSON.stringify(import.meta.resolve('./index.ts'))};
const chunk = Buffer.alloc(64 * 1024, 'x');
const chunks = ['"', ...Array.from({ length: 960 }, () => chunk), '"\\n2\\n'];
const [text, short] = await Array.fromAsync(
  ReadableStream.from(chunks).pipeThrough(new JsonLinesDecoder()),
);
parentPort.postMessage([text.length, short]);
`;

  // A heap that runs out ends the thread with ERR_WORKER_OUT_OF_MEMORY, which
  // rejects the wait. A decoder that keeps the parts of the long line while it
  // parses the line needs more than 130 MB.
  await using worker = new Worker(script, {
    eval: true,
    resourceLimits: { maxOldGenerationSizeMb: 130 },
  });
  const messages: unknown[] = [];
  worker.on('message', (message) => {
    messages.push(message);
  });
  const exit: unknown[] = await once(worker, 'exit');

  assert.deepEqual(messages, [[960 * 64 * 1024, 2]]);
  assert.deepEqual(exit, [0]);
});

void test('a null line between two values gives all three values', async () => {
  const values = await decoded(['{"a":1}\nnull\n{"b":2}\n']);

  assert.deepEqual(values, [{ a: 1 }, null, { b: 2 }]);
});

void test.each(
  [
    { line: '7', value: 7 },
    { line: '"text"', value: 'text' },
    { line: 'true', value: true },
    { line: 'false', value: false },
    { line: 'null', value: null },
  ],
  ({ line, value }) =>
    test(`a line of the JSON scalar ${line} gives its value`, async () => {
      const values = await decoded([`${line}\n`]);

      assert.deepEqual(values, [value]);
    }),
);

void test('a line that ends with \\r\\n gives one value', async () => {
  const values = await decoded(['{"a":1}\r\n"b"\r\n']);

  assert.deepEqual(values, [{ a: 1 }, 'b']);
});

void test('a last line with no \\n at the end of the stream gives its value', async () => {
  const values = await decoded(['{"a":1}\n{"b":', '2}']);

  assert.deepEqual(values, [{ a: 1 }, { b: 2 }]);
});

void test('a string chunk decodes the same as its UTF-8 bytes', async () => {
  const text = '{"s":"é😀"}\n[1,2]\n';

  const fromText = await decoded([text]);
  const fromBytes = await decoded([new TextEncoder().encode(text)]);

  assert.deepEqual(fromText, [{ s: 'é😀' }, [1, 2]]);
  assert.deepEqual(fromBytes, fromText);
});

void test.each(
  [
    {
      name: 'a warning line',
      line: '(node:1) Warning: something',
      after: '\n{"after":3}\n',
    },
    { name: 'a cut object', line: '{"a":1', after: '\n{"after":3}\n' },
    { name: 'a cut last line with no \\n', line: '{"a":', after: '' },
  ],
  ({ name, line, after }) =>
    test(`${name} errors the stream with the SyntaxError of JSON.parse after the values before it, and destroys the source`, async () => {
      const source = new PassThrough();
      const reader = Readable.toWeb(source)
        .pipeThrough(new JsonLinesDecoder())
        .getReader();
      source.write('{"before":1}\n[2]\n');
      const before = [(await reader.read()).value, (await reader.read()).value];

      source.end(line + after);

      await assert.rejects(reader.read(), (error) => {
        assert.ok(error instanceof SyntaxError);
        assert.throws(() => JSON.parse(line), {
          name: 'SyntaxError',
          message: error.message,
        });
        return true;
      });
      for (let turn = 0; turn < 10 && !source.destroyed; turn += 1) {
        await settled();
      }
      assert.deepEqual(before, [{ before: 1 }, [2]]);
      assert.ok(source.destroyed);
    }),
);

void test('a reader that stops reading destroys the Node.js source', async () => {
  const source = new PassThrough();
  const values = Readable.toWeb(source).pipeThrough(new JsonLinesDecoder());
  source.write('{"a":1}\n');

  let first: unknown;
  for await (const value of values) {
    first = value;
    break;
  }
  for (let turn = 0; turn < 10 && !source.destroyed; turn += 1) {
    await settled();
  }

  assert.deepEqual(first, { a: 1 });
  assert.ok(source.destroyed);
});

void test('the decoder stops pulling from the source while its reader is slow', async () => {
  const lines = 100_000;
  let pulls = 0;
  const source = new ReadableStream<string>(
    {
      pull(controller) {
        pulls += 1;
        if (pulls > lines) controller.close();
        else controller.enqueue(`{"n":${pulls}}\n`);
      },
    },
    new CountQueuingStrategy({ highWaterMark: 1 }),
  );
  const values = source.pipeThrough(new JsonLinesDecoder());

  let before;
  do {
    before = pulls;
    await settled();
  } while (pulls !== before);
  const pullsWhileNobodyReads = pulls;
  const all = await Array.fromAsync(values);

  // One line in the queue of the source (its highWaterMark of 1), one in the
  // writable side of the decoder (the highWaterMark of 1 of a TransformStream)
  // and one that the pipe holds.
  assert.ok(
    pullsWhileNobodyReads <= 3,
    `the decoder pulled ${pullsWhileNobodyReads} lines before its reader read`,
  );
  assert.equal(all.length, lines);
});
