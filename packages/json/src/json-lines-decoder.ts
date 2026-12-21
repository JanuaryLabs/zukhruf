import { Transform, type TransformCallback } from 'node:stream';

/**
 * Decodes JSON Lines: bytes or text in, one value out for each line. A chunk
 * can end inside a line or inside a UTF-8 character: the part waits for the
 * next chunk. An empty line gives no value. A line that is not JSON destroys
 * the stream with the SyntaxError of JSON.parse.
 */
export class JsonLinesDecoder extends Transform {
  readonly #decoder = new TextDecoder();
  #pending = '';

  constructor() {
    super({ readableObjectMode: true });
  }

  override _transform(
    chunk: Uint8Array,
    _encoding: BufferEncoding,
    callback: TransformCallback,
  ): void {
    const lines = (
      this.#pending + this.#decoder.decode(chunk, { stream: true })
    ).split('\n');
    this.#pending = lines.pop() ?? '';
    this.#pushValues(lines, callback);
  }

  override _flush(callback: TransformCallback): void {
    this.#pushValues([this.#pending + this.#decoder.decode()], callback);
  }

  #pushValues(lines: string[], callback: TransformCallback): void {
    try {
      for (const line of lines) if (line.trim()) this.push(JSON.parse(line));
    } catch (error) {
      callback(Error.isError(error) ? error : new Error(String(error)));
      return;
    }
    callback();
  }
}
