# JSON

The JSON context decodes a stream of JSON text into JSON values.

## Language

**JSON Lines**:
A text format with one JSON value on each line, in UTF-8, with `\n` after each line ([jsonlines.org](https://jsonlines.org/)). The [NDJSON spec](https://github.com/ndjson/ndjson-spec) names the same format.
_Avoid_: JSONL in prose (it is the file extension), NDJSON in names

**Line**:
The text between two `\n` characters, or between the last `\n` and the end of the stream.
_Avoid_: Record, row, message (the meaning that a protocol gives a line)

**Value**:
What `JSON.parse` gives for one line: an object, an array, a string, a number, a boolean or `null`.
_Avoid_: Event (the meaning that a log gives a value), item

**Chunk**:
One piece of bytes or text that the source gives. A chunk has no relation to the lines: it can hold many lines, or a part of one.
_Avoid_: Frame, packet

**Pending part**:
The text of a line that has no `\n` yet. It waits for the next chunk.
_Avoid_: Buffer, rest

**Bad line**:
A line that is not empty and that `JSON.parse` refuses.
_Avoid_: Invalid record, corrupt line
