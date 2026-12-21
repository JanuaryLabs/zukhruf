# The decoder is a Node.js Transform with an object-mode readable side

Superseded in part on 2026-12-21 (#9490) for the kind of stream. `JsonLinesDecoder` is a Web `TransformStream`, because `push(null)` ends a Node.js `Readable` and a JSON line can hold `null`; the rules of a line stay ([ADR 0003](./0003-the-decoder-is-a-web-transformstream-so-that-a-null-line-is-a-value.md)).

Status: Accepted 2026-12-21 (backlog #9490). Ezz approved the paper on 2026-12-21 ("Approve (Recommended)") and the name `JsonLinesDecoder`.

Decision-makers: the zukhruf session of 2026-12-21 (JSON Lines count), from the count of the copies and the probes below; Ezz chose a package of ours over an adoption of `@discoveryjs/json-ext` ("Build @zukhruf/json (Recommended)") and the home `@zukhruf/json` ("New @zukhruf/json (Recommended)").

Seven places of shipped code decode JSON Lines from a live stream with the same rule, in four repositories: `@zukhruf/docker` (`src/ndjson.ts`, private), `@zukhruf/mutex` and its copy in `@zukhruf/single-flight` (`SocketConnection` in `socket-connection.ts`), `@zukhruf/model-discovery` (`DiskWalk#discover` in `src/disk-walk.ts`), elt (`eventkit-store.ts`), trashbot (`src/claude/supervisor.ts:150-172`) and WindTunnel (`arm.mjs:254-258`). About 25 tests do it by hand too, and the semantic-layer server tests read the log of their server this way. That is past the third place of the Rule of Three. Node.js 26 has no JSON Lines decoder.

Docker chose a `Transform` for its events: `Readable.from()` of an async generator did not end at a destroy, because the destroy waits for the generator, and the generator waits for the next chunk of a quiet stream ([docker ADR 0017](../../../docker/docs/adr/0017-watch-opens-a-node-stream-of-events-at-the-engine-clock-before-its-request-so-it-loses-no-event-after-it-resolves.md), line 50).

## Decision

`JsonLinesDecoder` is a class that extends `Transform` of `node:stream`. Its writable side takes bytes or strings (a string is written as its UTF-8 bytes, the `decodeStrings` default of `Writable`). Its readable side is in object mode and gives one value for each line. The class takes no options.

- A `TextDecoder` with `{ stream: true }` keeps a UTF-8 character that a chunk cuts. The text after the last `\n` waits as the pending part.
- At the end of the source (`_flush`), the pending part is decoded as the last line, so a last line with no `\n` gives its value.
- `JSON.parse` reads `\r` as whitespace, so a `\r\n` line needs no rule of its own.
- The code moves from `@zukhruf/docker` `src/ndjson.ts`, which goes, with its async generator `ndjson()`. A consumer iterates the decoder itself.

## Considered Options

- **Adopt `@discoveryjs/json-ext` 1.1.0** (31 063 712 downloads a week, no dependencies). It passes each rule of the format in a probe: a value as soon as its line ends, a cut UTF-8 character, a bad line, an empty line, `\r\n`, a last line with no `\n`, and a reject 201 ms after a destroy. It lost for two reasons. It gives a callback (`onRootValue`) and a promise of the count, not a stream, so `pipeline()` and `find()` need our own wrapper. And it reads ahead of a slow consumer: it read 3 of 3 chunks before the first handler of 100 ms ended, so the values collect in memory. Ezz chose to build.
- **A Web `TransformStream`, as Deno's `JsonParseStream`.** Every consumer reads a Node.js stream (a child process, a socket, an `http.IncomingMessage`), so each one would convert with `Readable.toWeb()` and back.
- **An async generator, as docker's `ndjson()`.** A destroy does not end it while the source is quiet (docker ADR 0017).
- **Two stages, a line splitter and a parser, as Deno's `TextLineStream` and `JsonParseStream`.** No consumer needs the lines without the parse: `Process#lines()` already gives lines.

## Consequences

- A consumer writes `source.pipe(new JsonLinesDecoder())`, or `pipeline(source, decoder)` when a destroy must reach the source.
- `@zukhruf/docker` depends on `@zukhruf/json`. Both are base packages (root ADR 0001).
- A line has no length limit. A source that never writes `\n` grows the pending part.

## Confirmation

- The probes of 2026-12-21, in the scratch folder of the session: `@discoveryjs/json-ext` 1.1.0 on Node.js 26.14.0 (`probe.mjs`, `probe2.mjs`).
- `src/json-lines-decoder.test.ts`, 15 tests: each row of the README table "How a line is decoded", a destroy of a quiet source under `pipeline()`, and backpressure on both sides. 12 mutations of the decoder in memory (write-test `mutate.mjs`), each caught by its test: parse only at the end, drop the pending part, `stream: false`, keep an empty or a whitespace line, no `_flush` decode, `decodeStrings: false`, wrap the `SyntaxError`, skip a bad line, a `_destroy` that never calls back, and a high-water mark of 1e9 on either side. The `\r\n` row has a test but no mutation: `JSON.parse` gives that behaviour, not the decoder.
