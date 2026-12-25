# A line that is not JSON destroys the stream, and an empty line gives no value

Amended on 2026-12-25 (#10924) for "A reader that keeps up gets them all": it gets each value of the chunks before the bad line. Of the chunk that holds the bad line, it gets only the values that it reads before the error reaches the stream ([ADR 0003](./0003-the-decoder-is-a-web-transformstream-so-that-a-null-line-is-a-value.md)).

Changed in part on 2026-12-21 (#9490) for "The values before it were given": the decoder pushes each value before the bad line, but the destroy drops each value that the reader has not read yet, because the async iterator of a `Readable` checks `destroyed` before it reads. A reader that keeps up gets them all. A Web stream drops its queue at `controller.error` the same way, so Deno's `JsonParseStream` behaves alike. The test `src/json-lines-decoder.test.ts` reads each value as it comes. Thus `DiskWalk` of `@zukhruf/model-discovery` keeps its own read: after a SIGKILL cuts the last line of its walker, each line before the cut must stand, and the decoder would drop up to its high-water mark of unread values.

Status: Accepted 2026-12-21 (backlog #9490). Ezz approved the paper on 2026-12-21 ("Approve (Recommended)").

Decision-makers: the zukhruf session of 2026-12-21 (JSON Lines count), from the leading tools below; Ezz ruled that the semantic-layer server tests take this rule too ("Strict, like the leaders (Recommended)").

The copies have four rules for a bad line. Docker, the mutex socket, model-discovery, elt, trashbot and WindTunnel fail the whole stream. `Coprocess` of `@zukhruf/process` fails only the one `receive()` that read the line (process ADR 0007). The hello of the mutex socket reads a bad first line as "no hello" (`parse` in `handshake.ts`). The semantic-layer server tests keep the line as `{ line }`. For an empty line, docker and trashbot give no value, and the sites that call `JSON.parse` on each line of `readline` throw, because `JSON.parse('')` is a `SyntaxError`.

## Decision

A bad line destroys the decoder with the `SyntaxError` of `JSON.parse`, unchanged. The values before it were given. An empty line, or a line of only whitespace, gives no value.

The package has no error class of its own: a caller does the same thing for each bad line, so a class would not change its next step (root ADRs 0010 and 0011 cover warnings, not this).

## Considered Options

- **Skip a bad line**, as ndjson 2 with `strict: false`. A skipped line hides a broken writer, and no consumer reads that way.
- **Keep a bad line as a value**, as the semantic-layer tests. Then each value has two shapes, and each reader must check which one it has. Ezz ruled that semantic-layer takes the strict rule.
- **Fail one read**, as `Coprocess`. That rule belongs to a request and its answer, not to a stream; `Coprocess` keeps it.
- **An option for the rule.** One option would give three behaviours to test and to document, for a choice that only the protocol above the decoder can make.

## Consequences

- The semantic-layer server tests fail when their server writes a line that is not JSON. The server logs through `@zukhruf/evlog` and starts with `--no-warnings`.
- The hello of the mutex socket keeps its own rule above the decoder.
- A site that read an empty line as an error now gets no value for it.

## Confirmation

- Deno `@std/json` `JsonParseStream` errors the stream with a `SyntaxError`, and skips an empty chunk (`json/parse_stream.ts`, `json/_common.ts`).
- execa 10.2.1 with a transform in object mode rejects the subprocess with the `SyntaxError` as the cause (probed 2026-12-21).
- ndjson 2.0.0 emits `'error'` with `strict: true`, its default, and skips an empty row (`index.js:11-26`).
- The [NDJSON spec](https://github.com/ndjson/ndjson-spec): a parser SHOULD raise an error on a line that is not JSON, and MAY ignore empty lines.
