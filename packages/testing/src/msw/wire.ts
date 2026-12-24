/** The head of a request of a child process: the first line of the body of its channel request. The body of the request follows the line. */
export interface RequestHead {
  readonly method: string;
  readonly url: string;
  readonly headers: [string, string][];
  /** `false` when the request has no body, as a `GET` has none. */
  readonly body: boolean;
}

/** The answer of the interception to a request of a child process: the first line of the body of the channel response. The body of the response follows the line. */
export type AnswerHead =
  | {
      readonly kind: 'response';
      readonly status: number;
      readonly statusText: string;
      readonly headers: [string, string][];
      /** `false` when the response has no body, as a 204 has none: a `Response` with a null-body status cannot take a stream. */
      readonly body: boolean;
    }
  | {
      /** A handler gave `passthrough()`: the child sends the request to the network itself. */
      readonly kind: 'passthrough';
    };

/** The channel response status that refuses a request: the child fails the request with a network error. */
export const refusal = 502;

const newline = 0x0a;

/** The bytes of the head line. */
export function headLine(head: RequestHead | AnswerHead): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify(head)}\n`);
}

/** The bytes of the head line, then each chunk of the body as it arrives. */
export async function* withHead(
  head: RequestHead | AnswerHead,
  body: AsyncIterable<Uint8Array> | null,
): AsyncGenerator<Uint8Array> {
  yield headLine(head);
  if (body !== null) yield* body;
}

function isHeaders(value: unknown): value is [string, string][] {
  return (
    Array.isArray(value) &&
    value.every(
      (pair) =>
        Array.isArray(pair) &&
        pair.length === 2 &&
        pair.every((part) => typeof part === 'string'),
    )
  );
}

export function isRequestHead(head: unknown): head is RequestHead {
  return (
    typeof head === 'object' &&
    head !== null &&
    'method' in head &&
    typeof head.method === 'string' &&
    'url' in head &&
    typeof head.url === 'string' &&
    'headers' in head &&
    isHeaders(head.headers) &&
    'body' in head &&
    typeof head.body === 'boolean'
  );
}

export function isAnswerHead(head: unknown): head is AnswerHead {
  if (typeof head !== 'object' || head === null || !('kind' in head))
    return false;
  if (head.kind === 'passthrough') return true;
  return (
    head.kind === 'response' &&
    'status' in head &&
    typeof head.status === 'number' &&
    'statusText' in head &&
    typeof head.statusText === 'string' &&
    'headers' in head &&
    isHeaders(head.headers) &&
    'body' in head &&
    typeof head.body === 'boolean'
  );
}

/** Reads the head line of a channel body, which `isHead` accepts. Gives the head, and a stream of the body after the line that gives each chunk as it arrives. */
export async function readHead<Head extends RequestHead | AnswerHead>(
  body: AsyncIterable<Uint8Array>,
  isHead: (head: unknown) => head is Head,
): Promise<[Head, ReadableStream<Uint8Array>]> {
  const chunks = body[Symbol.asyncIterator]();
  let read = new Uint8Array();
  for (;;) {
    const end = read.indexOf(newline);
    if (end !== -1) {
      const head: unknown = JSON.parse(
        new TextDecoder().decode(read.subarray(0, end)),
      );
      if (!isHead(head))
        throw new Error('The head of a channel body has other fields.');
      const after = read.subarray(end + 1);
      const rest = new ReadableStream<Uint8Array>({
        start(controller) {
          if (after.length > 0) controller.enqueue(after);
        },
        async pull(controller) {
          const chunk = await chunks.next();
          if (chunk.done === true) controller.close();
          else controller.enqueue(chunk.value);
        },
        // A cancel before the first read also ends the channel body, so its connection does not stay busy.
        async cancel() {
          await chunks.return?.();
        },
      });
      return [head, rest];
    }
    const chunk = await chunks.next();
    if (chunk.done === true) {
      throw new Error(
        'The channel body ended before the end of its head line.',
      );
    }
    read = Buffer.concat([read, chunk.value]);
  }
}
