# @zukhruf/json

Decode a stream of [JSON Lines](https://jsonlines.org/) into one JSON value for each line. A child process, a socket or an HTTP response gives bytes in chunks, and a chunk can end in the middle of a line or in the middle of a UTF-8 character. `JsonLinesDecoder` keeps the part of a line until the rest arrives, and gives each value as soon as its line is complete, `null` too. A line that is not JSON stops the stream with the `SyntaxError` of `JSON.parse`.

`JsonLinesDecoder` is a Web `TransformStream`: bytes or text in, values out. The caller pipes a `ReadableStream` through it and reads it with `for await`, `getReader()` or `Array.fromAsync()`. A Node.js stream joins it with `Readable.toWeb()`. It waits for a slow reader (backpressure), and a reader that stops reading cancels the source.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```sh
npm install @zukhruf/json
```

```ts
import { JsonLinesDecoder } from '@zukhruf/json';

const values = ReadableStream.from([
  '{"a":1}\nnull\n{"b":',
  '2}\n',
]).pipeThrough(new JsonLinesDecoder());
for await (const value of values) console.log(value);
// { a: 1 }
// null
// { b: 2 }
```

## Read the JSON log of a child process

A server logs one JSON event for each line. The test waits for the event that says the server listens.

```ts
import { Readable } from 'node:stream';

import { JsonLinesDecoder } from '@zukhruf/json';
import { Command } from '@zukhruf/process';

await using server = await new Command(process.execPath, ['src/server.ts'], {
  env,
  clock: globalThis,
}).start({ stdin: 'ignore', stdout: 'stream', stderr: 'inherit' });

const events = Readable.toWeb(server.stdout).pipeThrough(
  new JsonLinesDecoder(),
);
const started = Promise.withResolvers<void>();
events
  .pipeTo(
    new WritableStream({
      write(event) {
        if ((event as { event?: string } | null)?.event === 'server.started') {
          started.resolve();
        }
      },
      close() {
        started.reject(new Error('The server ended before it started'));
      },
    }),
  )
  .catch(started.reject);
await started.promise;
```

The pipe reads on after the event, so the server can write its next lines. A `break` in a `for await` loop over `events` cancels the pipe, and `Readable.toWeb()` then destroys `server.stdout`: the next write of the server fails, and the server can end. A line that is not JSON destroys `server.stdout` too. When it comes before the event, `started.promise` rejects with the `SyntaxError`.

## Decode the body of an HTTP response

The body of a `fetch()` response is a `ReadableStream` of bytes already:

```ts
const response = await fetch(url);
for await (const event of response.body!.pipeThrough(new JsonLinesDecoder())) {
  handle(event);
}
```

An `http.IncomingMessage` joins with `Readable.toWeb(response)`, and an async iterable of chunks with `ReadableStream.from(chunks)`. The Docker Engine API gives its events and its build progress this way ([docker ADR 0017](../docker/docs/adr/0017-watch-opens-a-node-stream-of-events-at-the-engine-clock-before-its-request-so-it-loses-no-event-after-it-resolves.md)). A consumer that needs a Node.js `Readable` in object mode converts back with `Readable.fromWeb(stream, { objectMode: true })`, as `docker.watch()` does; that `Readable` ends at a `null` value, as each Node.js `Readable` does.

## How a line is decoded

| Input                                                                 | What happens                                                                                                                                                                                        |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A complete line (`{"a":1}\n`)                                         | One value                                                                                                                                                                                           |
| A line that holds `null`, or another JSON scalar (`7`, `"s"`, `true`) | One value: `null` is a value like any other ([ADR 0003](./docs/adr/0003-the-decoder-is-a-web-transformstream-so-that-a-null-line-is-a-value.md))                                                    |
| A chunk that ends in a line or in a UTF-8 character                   | The part waits for the next chunk                                                                                                                                                                   |
| An empty line, or a line of only whitespace                           | No value                                                                                                                                                                                            |
| A line that ends with `\r\n`                                          | One value: `JSON.parse` reads `\r` as whitespace                                                                                                                                                    |
| A last line with no `\n` at the end of the stream                     | One value                                                                                                                                                                                           |
| A line that is not JSON (`(node:1) Warning: …`, `{"a":1`)             | The stream errors with the `SyntaxError` of `JSON.parse`, and the source is cancelled ([ADR 0002](./docs/adr/0002-a-line-that-is-not-json-destroys-the-stream-and-an-empty-line-gives-no-value.md)) |
| A string chunk (a source with `setEncoding`, or text)                 | The same as its UTF-8 bytes                                                                                                                                                                         |

## Errors

| Error         | When                                                                                                                                                                     |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SyntaxError` | A line is not JSON. It is the error of `JSON.parse`, unchanged; its message quotes the text                                                                              |
| `RangeError`  | A line that comes in more than one chunk is longer than the longest string of V8 (`constants.MAX_STRING_LENGTH` of `node:buffer`, about 512 MB): `Invalid string length` |

The error drops the values that wait in the queue of the decoder and that the reader has not read yet, as `controller.error` of any Web stream does. A reader that keeps up gets each value of the chunks before the bad line, and then the `SyntaxError`. Of the chunk that holds the bad line, it gets only the values that it reads before the error reaches the stream, often one or two: do not depend on the number.

## What the package does not do

- **It does not keep a line that is not JSON.** A protocol that reads a bad line as "absent" (the hello of the mutex socket) or as one failed request (`Coprocess`) decides that above the decoder ([ADR 0002](./docs/adr/0002-a-line-that-is-not-json-destroys-the-stream-and-an-empty-line-gives-no-value.md)).
- **It does not encode.** A writer writes `JSON.stringify(value, null) + '\n'`. That is one line, and the root ADR 0001 keeps a tiny helper copied. The `null` replacer changes no byte, but on Node 26, `JSON.stringify(value)` ends the process when the value holds one text of 256 MiB or more ([nodejs/node#66489](https://github.com/nodejs/node/issues/66489)).
- **It does not parse one large JSON document in chunks.** `@discoveryjs/json-ext` `parseChunked()` does that.
- **It does not read Server-Sent Events.** SSE frames an event with `data:` lines and a blank line, not one value for each line.
- **It does not keep the values before a bad line for a slow reader.** The error drops each value that the reader has not read yet, as a Web stream does at `controller.error` (probed on Node.js 26.15.0: a `for await` loop that starts after the chunk `1\n2\n3\nnope\n` came gets `1`, then the `SyntaxError`). So `DiskWalk` of `@zukhruf/model-discovery`, which keeps every line before a last line that a SIGKILL cut, keeps its own read of `Process#lines()` ([ADR 0002](./docs/adr/0002-a-line-that-is-not-json-destroys-the-stream-and-an-empty-line-gives-no-value.md)).
- **It does not limit the length of a line.** A source that never writes `\n` grows the pending part. No consumer needs a limit today; split2's `maxLength` is the precedent if one does.

## Who uses it

Each consumer and the copy that it replaces (count of 2026-12-21, backlog #9490).

| Consumer                                                        | How                                                                                                                                                                                                                                                                                                                                                                                                                | Record                            |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------- |
| `@zukhruf/docker` events, watch and progress                    | `Readable.toWeb(response).pipeThrough(new JsonLinesDecoder())` in `Docker#events` and `Docker#watch` (`Docker#watch` gives a `PassThrough` that `pipeline()` joins to `Readable.fromWeb()` of it, so a destroy still rejects a waiting read), and `ReadableStream.from(chunks).pipeThrough(new JsonLinesDecoder())` in `readProgress` and `readBuildProgress`; its private `NdjsonDecoder` and `ndjson()` are gone | #9490 (d0b882f9)                  |
| `@zukhruf/mutex` and `@zukhruf/single-flight` socket connection | `Readable.toWeb(socket).pipeThrough(new JsonLinesDecoder(), { preventCancel: true })` in `SocketConnection#read`, in place of `readline` and `JSON.parse`; a `null` line reaches the listener                                                                                                                                                                                                                      | #9490                             |
| elt `@eltjs/eventkit` store                                     | to replace `Process#lines()` and `JSON.parse` (`eventkit-store.ts`)                                                                                                                                                                                                                                                                                                                                                | elt #9496                         |
| semantic-layer server tests                                     | to replace `readline` and `parsed()` of the child-process harness, which semantic-layer deleted in f65f83d (2026-12-23): no use remains                                                                                                                                                                                                                                                                            | semantic-layer #9495              |
| trashbot Claude supervisor                                      | to replace its own buffer and `indexOf('\n')` (`src/claude/supervisor.ts`)                                                                                                                                                                                                                                                                                                                                         | trashbot #9497                    |
| WindTunnel Python bridge                                        | to replace `readline` and `JSON.parse` (`jev/ultrafast/arm.mjs`)                                                                                                                                                                                                                                                                                                                                                   | WindTunnel #9498                  |
| context-compiler `apps/desktop`                                 | `Readable.toWeb(run.stdout).pipeThrough(new JsonLinesDecoder())` in `Cli#watchStatus` (`src/main/cli.ts`): the lines of `context-compiler status --watch --json`, a feed that lasts as long as the app                                                                                                                                                                                                             | none: a new consumer (2026-12-25) |

## The same concepts in other systems

| Concept                      | Other systems                                                                                                                                                                                                                                                           |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A stream of JSON values      | Deno `@std/streams` `TextLineStream` then `@std/json` `JsonParseStream`; Go `encoding/json` `Decoder`; .NET `JsonSerializer.DeserializeAsyncEnumerable(stream, topLevelValues: true)`                                                                                   |
| A bad line fails the stream  | Deno `JsonParseStream` (a `SyntaxError` errors the stream); execa 10 transform with `objectMode` (rejects the subprocess); split2 4 with a throwing mapper; ndjson 2 `strict: true`; the [NDJSON spec](https://github.com/ndjson/ndjson-spec) ("SHOULD raise an error") |
| An empty line gives no value | Deno `JsonParseStream`, ndjson 2, the NDJSON spec ("MAY ignore empty lines")                                                                                                                                                                                            |

Why no npm package does this job here (searched 2026-12-21: `@stdlib` `ndjson` and `jsonl`, npm `ndjson parse stream`):

| Package                      | Version, last release, weekly downloads | Why not                                                                                                                                                                                                                           |
| ---------------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@discoveryjs/json-ext`      | 1.1.0, 2026-05, 31 063 712              | `parseChunked(input, { mode: 'jsonl', onRootValue })` calls back and resolves with a count: no stream to pipe, and it reads the next chunk before a slow handler ends (probed: 3 of 3 chunks read before the first handler ended) |
| `ndjson`                     | 2.0.0, 2022-06, 2 667 129               | no release in four years; it depends on `split2` 3                                                                                                                                                                                |
| `split2` and a mapper        | 4.2.0, 2023-03, 165 745 881             | a line splitter; the JSON rule is the caller's mapper                                                                                                                                                                             |
| `@stdlib/utils-parse-ndjson` | 0.1.2, 2026-02, 24                      | parses a whole string, not a stream                                                                                                                                                                                               |

Node.js 26 has no JSON Lines decoder and no `TextLineStream` (probed: no export of a built-in module matches `ndjson`, `jsonl`, `jsonlines`, `linestream` or `jsonparse`).

## API

```ts
/**
 * Decodes JSON Lines: bytes or text in, one value out for each line, `null`
 * too. A chunk can end inside a line or inside a UTF-8 character: the part
 * waits for the next chunk. An empty line gives no value. A line that is not
 * JSON errors the stream with the SyntaxError of JSON.parse.
 */
export class JsonLinesDecoder extends TransformStream<
  Uint8Array | string,
  unknown
> {
  constructor();
}
```

## Documentation

**Decisions**

- [ADR 0001](./docs/adr/0001-the-decoder-is-a-node-transform-with-an-object-mode-readable-side.md): the decoder is a Node.js Transform with an object-mode readable side (superseded in part by ADR 0003).
- [ADR 0002](./docs/adr/0002-a-line-that-is-not-json-destroys-the-stream-and-an-empty-line-gives-no-value.md): a line that is not JSON destroys the stream, and an empty line gives no value.
- [ADR 0003](./docs/adr/0003-the-decoder-is-a-web-transformstream-so-that-a-null-line-is-a-value.md): the decoder is a Web TransformStream, so that a null line is a value.

**Copied code**: [Code copied in this package](./docs/copied-code.md) records each copy of code in this package, as the Rule of Three asks.
