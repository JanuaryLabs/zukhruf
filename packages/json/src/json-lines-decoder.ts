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
        const end = text.lastIndexOf('\n');
        if (end === -1) {
          pending += text;
          return;
        }
        const lines = pending + text.slice(0, end);
        pending = text.slice(end + 1);
        enqueueValues(lines, controller);
      },
      flush(controller) {
        enqueueValues(pending + decoder.decode(), controller);
      },
    });
  }
}
