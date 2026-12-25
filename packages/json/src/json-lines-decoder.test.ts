import assert from 'node:assert/strict';
import { PassThrough, Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { getHeapStatistics } from 'node:v8';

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

// Measured for each character of this line: about 4 to 12 bytes on this code,
// about 1,020 on a decoder that searches the pending text at each chunk.
void test('the memory that a long line in many chunks allocates grows with its length, not with its square', async () => {
  const chunk = 'x'.repeat(1024);
  const chunks = ['"', ...Array.from({ length: 2000 }, () => chunk), '"\n'];
  const text = chunk.repeat(2000);
  const before = getHeapStatistics().total_allocated_bytes;

  const values = await decoded(chunks);

  const allocated = getHeapStatistics().total_allocated_bytes - before;
  assert.deepEqual(values, [text]);
  assert.ok(
    allocated < 100 * text.length,
    `${allocated} bytes for a line of ${text.length} characters`,
  );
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
