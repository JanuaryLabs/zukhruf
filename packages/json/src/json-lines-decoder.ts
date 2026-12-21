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
      lines: string[],
      controller: TransformStreamDefaultController<unknown>,
    ): void => {
      for (const line of lines) {
        if (line.trim()) controller.enqueue(JSON.parse(line));
      }
    };
    super({
      transform(chunk, controller) {
        const bytes = typeof chunk === 'string' ? encoder.encode(chunk) : chunk;
        const lines = (pending + decoder.decode(bytes, { stream: true })).split(
          '\n',
        );
        pending = lines.pop() ?? '';
        enqueueValues(lines, controller);
      },
      flush(controller) {
        enqueueValues([pending + decoder.decode()], controller);
      },
    });
  }
}
