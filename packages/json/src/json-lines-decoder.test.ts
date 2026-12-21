import assert from 'node:assert/strict';
import { PassThrough, Readable, getDefaultHighWaterMark } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setImmediate } from 'node:timers/promises';

import { test } from '@zukhruf/parameterized-test';

import { JsonLinesDecoder } from './index.ts';

async function decoded(chunks: (string | Uint8Array)[]): Promise<unknown[]> {
  const decoder = new JsonLinesDecoder();
  let values: unknown[] = [];
  await assert.doesNotReject(async () => {
    [values] = await Promise.all([
      decoder.toArray(),
      pipeline(Readable.from(chunks), decoder),
    ]);
  });
  return values;
}

// Lets the streams move every chunk they can move: Node.js passes a chunk on
// in process.nextTick and microtasks, which all run before the next turn of
// the event loop.
async function settled(): Promise<void> {
  await setImmediate();
}

void test('a complete line gives its value while the source is still open', async () => {
  const source = new PassThrough();
  const decoder = new JsonLinesDecoder();
  const done = pipeline(source, decoder);

  source.write('{"a":1}\n{"b":');
  await settled();
  const first: unknown = decoder.read();
  source.end('2}\n');
  const rest = await decoder.toArray();
  await done;

  assert.deepEqual(first, { a: 1 });
  assert.deepEqual(rest, [{ b: 2 }]);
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
    test(`${name} destroys the stream with the SyntaxError of JSON.parse after the values before it`, async () => {
      const source = new PassThrough();
      const decoder = new JsonLinesDecoder();
      const done = pipeline(source, decoder);
      const values = decoder.iterator({ destroyOnReturn: false });
      source.write('{"before":1}\n[2]\n');
      const before = [(await values.next()).value, (await values.next()).value];

      source.end(line + after);

      await assert.rejects(values.next(), (error) => {
        assert.ok(error instanceof SyntaxError);
        assert.throws(() => JSON.parse(line), {
          name: 'SyntaxError',
          message: error.message,
        });
        return true;
      });
      await assert.rejects(done, (error) => error === decoder.errored);
      assert.deepEqual(before, [{ before: 1 }, [2]]);
      assert.ok(decoder.destroyed);
    }),
);

void test('a destroy of a quiet source ends the decoder under pipeline', async () => {
  const source = new PassThrough();
  const decoder = new JsonLinesDecoder();
  const done = pipeline(source, decoder);
  const values = decoder.iterator({ destroyOnReturn: false });
  source.write('{"a":1}\n');
  await values.next();

  source.destroy();
  const ended = assert.rejects(done, { code: 'ERR_STREAM_PREMATURE_CLOSE' });
  for (let turn = 0; turn < 10 && !decoder.closed; turn += 1) await settled();

  assert.ok(decoder.closed);
  await ended;
});

void test('the decoder stops pulling from the source while its reader is slow', async () => {
  const lines = 100_000;
  let reads = 0;
  let bytesRead = 0;
  const source = new Readable({
    read() {
      reads += 1;
      if (reads > lines) {
        this.push(null);
        return;
      }
      const line = `{"n":${reads}}\n`;
      bytesRead += line.length;
      this.push(line);
    },
  });
  const decoder = new JsonLinesDecoder();
  const done = pipeline(source, decoder);

  let before;
  do {
    before = reads;
    await settled();
  } while (reads !== before);
  const bytesReadWhileNobodyReads = bytesRead;
  const values = await decoder.toArray();
  await done;

  // The buffer of the source and the writable buffer of the decoder each fill
  // to the default highWaterMark of a byte stream and pass it by one chunk.
  assert.ok(
    bytesReadWhileNobodyReads < 4 * getDefaultHighWaterMark(false),
    `the decoder pulled ${bytesReadWhileNobodyReads} bytes before its reader read`,
  );
  assert.equal(values.length, lines);
});
