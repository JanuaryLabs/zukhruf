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
  constructor() {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let pending = '';
    const enqueueValues = (
      text: string,
      controller: TransformStreamDefaultController<unknown>,
    ): void => {
      for (const line of text.split('\n')) {
        if (line.trim()) controller.enqueue(JSON.parse(line));
      }
    };
    super({
      transform(chunk, controller) {
        const bytes = typeof chunk === 'string' ? encoder.encode(chunk) : chunk;
        const text = decoder.decode(bytes, { stream: true });
        // Only the new text is searched: a search of the pending part at each
        // chunk makes a long line cost time by the square of its length.
        const firstEnd = text.indexOf('\n');
        if (firstEnd === -1) {
          pending += text;
          return;
        }
        const lastEnd = text.lastIndexOf('\n');
        // Only the first line joins the pending part: together with the lines
        // after it, a line that fits could pass V8's longest string.
        const firstLine = pending + text.slice(0, firstEnd);
        // Before the parse, so that the parts of a long line can be freed.
        pending = text.slice(lastEnd + 1);
        enqueueValues(firstLine, controller);
        enqueueValues(text.slice(firstEnd + 1, lastEnd), controller);
      },
      flush(controller) {
        enqueueValues(pending + decoder.decode(), controller);
      },
    });
  }
}
