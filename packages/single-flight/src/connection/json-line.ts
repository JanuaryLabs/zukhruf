/**
 * One message as one line of the socket's newline-delimited JSON. JSON escapes
 * newlines inside strings, so one line is always one message.
 */
export function jsonLine(message: unknown): string {
  // The null replacer changes no byte. It keeps V8 off a fast path that ends the process
  // for a flat text of 256 MiB or more: https://github.com/nodejs/node/issues/66489
  return `${JSON.stringify(message, null)}\n`;
}
