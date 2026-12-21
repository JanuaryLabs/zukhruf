# @zukhruf/json

Decode a stream of [JSON Lines](https://jsonlines.org/) into one JSON value for each line. A child process, a socket or an HTTP response gives bytes in chunks, and a chunk can end in the middle of a line or in the middle of a UTF-8 character. `JsonLinesDecoder` keeps the part of a line until the rest arrives, and gives each value as soon as its line is complete. A line that is not JSON stops the stream with the `SyntaxError` of `JSON.parse`.

`JsonLinesDecoder` is a Node.js `Transform`. Its readable side is in object mode, so the caller reads it with `for await`, `pipeline()` and the operators of `Readable`, such as `find()` and `filter()`. It waits for a slow reader (backpressure), and a destroy of the source or of the decoder ends both at once.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```sh
npm install @zukhruf/json
```

```ts
import { Readable } from 'node:stream';

import { JsonLinesDecoder } from '@zukhruf/json';

const values = Readable.from(['{"a":1}\n{"b":', '2}\n']).pipe(
  new JsonLinesDecoder(),
);
for await (const value of values) console.log(value);
// { a: 1 }
// { b: 2 }
```

## Read the JSON log of a child process

A server logs one JSON event for each line. The test waits for the event that says the server listens, and keeps every event.

```ts
import { JsonLinesDecoder } from '@zukhruf/json';
import { Command } from '@zukhruf/process';

const server = await new Command(process.execPath, ['src/server.ts'], {
  env,
  clock: globalThis,
}).start({ stdin: 'ignore', stdout: 'stream', stderr: 'stream' });

const events = server.stdout.pipe(new JsonLinesDecoder());
const started = await events.find((event) => event.event === 'server.started');
```

`find()` resolves with `undefined` when the stream ends before a value matches, and rejects with the `SyntaxError` when a line is not JSON.

## Decode the body of an HTTP response

```ts
import { pipeline } from 'node:stream/promises';

const events = new JsonLinesDecoder();
void pipeline(response, events);
for await (const event of events) handle(event);
```

`pipeline()` joins the two streams: a destroy of either one destroys the other. The Docker Engine API gives its events and its build progress this way ([docker ADR 0017](../docker/docs/adr/0017-watch-opens-a-node-stream-of-events-at-the-engine-clock-before-its-request-so-it-loses-no-event-after-it-resolves.md)).

## How a line is decoded

| Input                                                     | What happens                                                                                                                                                                 |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A complete line (`{"a":1}\n`)                             | One value                                                                                                                                                                    |
| A chunk that ends in a line or in a UTF-8 character       | The part waits for the next chunk                                                                                                                                            |
| An empty line, or a line of only whitespace               | No value                                                                                                                                                                     |
| A line that ends with `\r\n`                              | One value: `JSON.parse` reads `\r` as whitespace                                                                                                                             |
| A last line with no `\n` at the end of the stream         | One value                                                                                                                                                                    |
| A line that is not JSON (`(node:1) Warning: …`, `{"a":1`) | The stream is destroyed with the `SyntaxError` of `JSON.parse` ([ADR 0002](./docs/adr/0002-a-line-that-is-not-json-destroys-the-stream-and-an-empty-line-gives-no-value.md)) |
| A string chunk (a source with `setEncoding`)              | The same as its UTF-8 bytes                                                                                                                                                  |

## Errors

| Error         | When                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------- |
| `SyntaxError` | A line is not JSON. It is the error of `JSON.parse`, unchanged; its message quotes the text |

The destroy drops the values that wait in the decoder and that the reader has not read yet, as a destroy of any Node.js stream does. A reader that keeps up gets each value before the bad line, and then the `SyntaxError`.

## What the package does not do

- **It does not keep a line that is not JSON.** A protocol that reads a bad line as "absent" (the hello of the mutex socket) or as one failed request (`Coprocess`) decides that above the decoder ([ADR 0002](./docs/adr/0002-a-line-that-is-not-json-destroys-the-stream-and-an-empty-line-gives-no-value.md)).
- **It does not encode.** A writer writes `JSON.stringify(value) + '\n'`. That is one line, and the root ADR 0001 keeps a tiny helper copied.
- **It does not parse one large JSON document in chunks.** `@discoveryjs/json-ext` `parseChunked()` does that.
- **It does not read Server-Sent Events.** SSE frames an event with `data:` lines and a blank line, not one value for each line.
- **It does not keep the values before a bad line for a slow reader.** The destroy drops each value that the reader has not read yet, as a Web stream does at `controller.error`. So `DiskWalk` of `@zukhruf/model-discovery`, which keeps every line before a last line that a SIGKILL cut, keeps its own read of `Process#lines()` ([ADR 0002](./docs/adr/0002-a-line-that-is-not-json-destroys-the-stream-and-an-empty-line-gives-no-value.md)).
- **It does not limit the length of a line.** A source that never writes `\n` grows the pending part. No consumer needs a limit today; split2's `maxLength` is the precedent if one does.

## Who uses it

Each consumer and the copy that it replaces (count of 2026-12-21, backlog #9490).

| Consumer                                                        | How                                                                                                                                                                                                                           | Record               |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| `@zukhruf/docker` events, watch and progress                    | `compose(chunks, new JsonLinesDecoder())` in `Docker#events`, `readProgress` and `readBuildProgress`, and `pipeline(response, new JsonLinesDecoder())` in `Docker#watch`; its private `NdjsonDecoder` and `ndjson()` are gone | #9490 (d0b882f9)     |
| `@zukhruf/mutex` and `@zukhruf/single-flight` socket connection | to replace `readline` and `JSON.parse` in the constructor of `SocketConnection` (`socket-connection.ts`)                                                                                                                      | #9490, #2496         |
| elt `@eltjs/eventkit` store                                     | to replace `Process#lines()` and `JSON.parse` (`eventkit-store.ts`)                                                                                                                                                           | elt #9496            |
| semantic-layer server tests                                     | to replace `readline` and `parsed()` (`apps/server/src/testing/server.ts`)                                                                                                                                                    | semantic-layer #9495 |
| trashbot Claude supervisor                                      | to replace its own buffer and `indexOf('\n')` (`src/claude/supervisor.ts`)                                                                                                                                                    | trashbot #9497       |
| WindTunnel Python bridge                                        | to replace `readline` and `JSON.parse` (`jev/ultrafast/arm.mjs`)                                                                                                                                                              | WindTunnel #9498     |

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
 * Decodes JSON Lines: bytes or text in, one value out for each line. A chunk
 * can end inside a line or inside a UTF-8 character: the part waits for the
 * next chunk. An empty line gives no value. A line that is not JSON destroys
 * the stream with the SyntaxError of JSON.parse.
 */
export class JsonLinesDecoder extends Transform {
  constructor();
}
```

## Documentation

**Decisions**

- [ADR 0001](./docs/adr/0001-the-decoder-is-a-node-transform-with-an-object-mode-readable-side.md): the decoder is a Node.js Transform with an object-mode readable side.
- [ADR 0002](./docs/adr/0002-a-line-that-is-not-json-destroys-the-stream-and-an-empty-line-gives-no-value.md): a line that is not JSON destroys the stream, and an empty line gives no value.
