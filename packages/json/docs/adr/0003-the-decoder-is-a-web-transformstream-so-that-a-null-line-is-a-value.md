# The decoder is a Web TransformStream, so that a null line is a value

Tests changed on 2026-12-29 (#11961): the mutex test "a peer that sends a JSON line that is not a request keeps its key" is deleted. "a null line between two values gives all three values" in `src/json-lines-decoder.test.ts` shows that a `null` line is a value.

Amended on 2026-12-25 (#10924) for the consequence "A reader that waits on a read when the chunk with the bad line comes gets the first value of that chunk": of the chunk that holds the bad line, a reader gets only the values that it reads before the error reaches the stream, often one or two. Do not depend on the number. Probed on Node.js 26.15.0: of the one chunk `1\n2\n3\nnope\n`, a `for await` loop and `pipeTo()` get `1`, and a `getReader()` loop gets `1` and `2`, then the `SyntaxError`. When the chunk `0\n` comes before the chunk `1\n2\n3\n4\n5\nx\n`, a `for await` loop and a `getReader()` loop get `0`, `1` and `2`, and `pipeTo()` gets `0` and `1`.

Status: Accepted 2026-12-21 (backlog #9490).

Decision-makers: the zukhruf session of 2026-12-21 (JSON Lines count), from the probes below; Ezz chose "Web TransformStream (Recommended)" over keeping the Node.js `Transform` and refusing `null`.

`JsonLinesDecoder` was a Node.js `Transform` with an object-mode readable side ([ADR 0001](./0001-the-decoder-is-a-node-transform-with-an-object-mode-readable-side.md)). A line that holds the JSON value `null` made it call `push(null)`, and in a Node.js `Readable`, `push(null)` is the end of the stream, in object mode too. The next line then failed with `ERR_STREAM_PUSH_AFTER_EOF`. JSON Lines allows any JSON value on a line, and the mutex socket protocol must give `null` to its listener (the test "a peer that sends a JSON line that is not a request keeps its key" of `packages/mutex/src/lock-stores/socket/socket-store-coordinator.test.ts`).

A `ReadableStream` ends only at `controller.close()`, so `controller.enqueue(null)` is a chunk like any other. Deno's `@std/json` `JsonParseStream` is a `TransformStream` for this reason.

## Decision

`JsonLinesDecoder` extends the Web `TransformStream<Uint8Array | string, unknown>` of the global scope. It takes no options. A consumer pipes a `ReadableStream` through it and reads it with `for await`, `getReader()` or `Array.fromAsync()`.

- A string chunk is encoded to its UTF-8 bytes first, so a string and its bytes decode the same, and a UTF-8 character that a byte chunk cut still waits in order. A `TextDecoder` with `{ stream: true }` keeps the cut character, so a caller needs no `TextDecoderStream`.
- The text after the last `\n` waits as the pending part. `flush` decodes it as the last line, so a last line with no `\n` gives its value.
- Each line that `JSON.parse` reads is enqueued, `null` too. An empty line, or a line of only whitespace, gives no value. A bad line errors the stream with the `SyntaxError` of `JSON.parse`, unchanged ([ADR 0002](./0002-a-line-that-is-not-json-destroys-the-stream-and-an-empty-line-gives-no-value.md)).
- A Node.js source joins it with `Readable.toWeb(source)`. A Node.js consumer that needs a `Readable` in object mode, such as `docker.watch()`, takes `Readable.fromWeb(stream, { objectMode: true })`, and joins it with `pipeline()` to an object-mode `PassThrough` when a destroy must reject a waiting read.

## Considered Options

- **Keep the Node.js `Transform`, and refuse a `null` line** (error the stream on it). JSON Lines allows `null`, and the mutex socket protocol must give it to its listener, so the protocol would keep its own decoder: the copy that the package exists to remove.
- **Keep the Node.js `Transform`, and wrap each value in an envelope** (`{ value }`). Each reader would unwrap each value, for the sake of one value of the format, and a reader that forgets gives the envelope to its caller.

## Consequences

- A consumer writes `Readable.toWeb(source).pipeThrough(new JsonLinesDecoder())` for a Node.js source, and `ReadableStream.from(chunks).pipeThrough(new JsonLinesDecoder())` for an async iterable of chunks. `pipeline()` and `compose()` of `node:stream` are no longer the way in.
- A reader that stops (`break` in `for await`, `cancel()`) cancels the pipe, and the pipe cancels its source: `Readable.toWeb()` destroys the Node.js stream behind it. A bad line errors the readable side, and the pipe cancels the source the same way.
- The values that wait in the queue of the readable side are dropped at the error, as before at the destroy (ADR 0002). A reader that waits on a read when the chunk with the bad line comes gets the first value of that chunk, and the queue drops the rest of the values of that chunk (probed: one chunk `1\n2\n3\nnope\n` gives `1`, then the `SyntaxError`; the `Transform` of ADR 0001 gave only the `SyntaxError`).
- `Readable.fromWeb()` in object mode ends its `Readable` at a `null` chunk (`push(null)`), so a consumer that converts back to a Node.js stream cannot pass `null` on. `docker.watch()` does so; the engine sends no `null` line.
- `docker.watch()` gives an object-mode `PassThrough` that `pipeline()` joins to `Readable.fromWeb()` of the decoded response. Its destroy destroys the response, an error of the response destroys it, and a read that waits at a destroy rejects with `ERR_STREAM_PREMATURE_CLOSE` as before (probed; [docker ADR 0017](../../../docker/docs/adr/0017-watch-opens-a-node-stream-of-events-at-the-engine-clock-before-its-request-so-it-loses-no-event-after-it-resolves.md)). The `PassThrough` is needed: the stream of `Readable.fromWeb()` alone ends that read with no value, because Node's adapter pushes the end when its cancel answers the waiting read.

## Confirmation

- The probes of 2026-12-21 on Node.js 26.14.0, in the scratch folder of the session (`web/probe.ts`, `web-impl/probe.ts`, `web-impl/probe2.ts` to `probe4.ts`): `[1,null,{"s":"é"},2]` through `Readable.toWeb()`; a `break` in `for await` destroys the Node.js source; a source of 100 000 lines behind `Readable.toWeb()` gave 131 094 bytes while nobody read, then every value; a destroy of `Readable.fromWeb()` destroys the response, and an error of the response reaches it as the same object.
- `src/json-lines-decoder.test.ts`, 21 tests: each row of the README table "How a line is decoded", a `null` line between two values, a line of each JSON scalar, a reader that stops, and a slow reader that the decoder pulls at most three lines for. The mutations of the decoder in memory (write-test `mutate.mjs`), each caught by its test: drop `{ stream: true }`, drop the pending part, keep an empty or a whitespace line, no `flush` decode, skip `null`, keep only objects, cut a string chunk, wrap the `SyntaxError`, skip a bad line, parse only at the end (caught by the test of a line while the source is open, run alone: in the whole suite the slow-reader test runs past the limit on it), and a high-water mark of 1e9 on either side. The test of a reader that stops has no mutation: the decoder has no `cancel`, and the pipe and `Readable.toWeb()` cancel the source.
- Deno `@std/json` `JsonParseStream` is a `TransformStream<string, JsonValue>` that enqueues each parsed value, `null` too (`json/parse_stream.ts`).
