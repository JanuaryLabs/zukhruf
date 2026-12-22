import { randomUUID } from 'node:crypto';
import { type ServerResponse, createServer } from 'node:http';
import { basename, extname, join } from 'node:path';
import { Readable, pipeline } from 'node:stream';

import { HttpNetworkFrame, NetworkSource } from 'msw/experimental';

import { TemporaryFiles } from '@zukhruf/fs';

import {
  type AnswerHead,
  type RequestHead,
  readHead,
  refusal,
  withHead,
} from './wire.ts';

/** A request of a child process. Its answer goes back over the channel response. */
class ChannelFrame extends HttpNetworkFrame {
  readonly #response: ServerResponse;

  constructor(request: Request, response: ServerResponse) {
    super({ request });
    this.#response = response;
  }

  passthrough(): void {
    this.#send({ kind: 'passthrough' }, null);
  }

  respondWith(response?: Response): void {
    if (response === undefined) return;
    this.#send(
      {
        kind: 'response',
        status: response.status,
        statusText: response.statusText,
        headers: [...response.headers],
        body: response.body !== null,
      },
      response.body,
    );
  }

  /** A `Response` is the answer. Each other reason, such as the refusal of a request that no handler answers, refuses the request, and the child fails it with a network error. */
  errorWith(reason?: unknown): void {
    if (reason instanceof Response) {
      this.respondWith(reason);
      return;
    }
    this.refuse();
  }

  refuse(): void {
    if (this.#response.headersSent) return;
    this.#response.writeHead(refusal).end();
  }

  #send(head: AnswerHead, body: ReadableStream<Uint8Array> | null) {
    if (this.#response.headersSent) return;
    this.#response.writeHead(200, {
      'content-type': 'application/octet-stream',
    });
    // An error of the body destroys the channel response. The interceptor of the child then ends the body of the child, as it ends a mocked body that errors in a process (@mswjs/interceptors 0.45.16).
    pipeline(Readable.from(withHead(head, body)), this.#response, () => {});
  }
}

/**
 * The network source of the requests of the child processes of one
 * interception. Each request comes as one channel request: an HTTP request
 * over a Unix socket (a named pipe on Windows) that the preload of a child
 * sends. The path of the socket is known before the source listens, so
 * `intercept()` gives the URL of the preload at once. A channel request
 * without the token of the source is refused.
 */
export class ChannelSource extends NetworkSource {
  readonly #token = randomUUID();
  /** The directory of the socket: only its user can reach it. */
  readonly #directory = new TemporaryFiles().directorySync('zukhruf-msw-');
  readonly #path =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\${basename(this.#directory.path)}`
      : join(this.#directory.path, 'channel.sock');
  readonly #server = createServer((request, response) => {
    const token = new URL(
      request.url ?? '/',
      'http://localhost',
    ).searchParams.get('token');
    if (request.method !== 'POST' || token !== this.#token) {
      response.writeHead(403).end();
      return;
    }
    // A child that ends during its request ends the exchange: the child reads nothing more.
    this.#receive(request, response).catch((error: unknown) => {
      response.destroy(Error.isError(error) ? error : undefined);
    });
  });

  /** The URL of the preload: the file next to this module, with the path of the socket and the token in its query. */
  get preload(): URL {
    // `.ts` when Node runs the source, `.js` when it runs the build (ADR 0018).
    const extension = extname(import.meta.filename);
    const preload = new URL(`./preload${extension}`, import.meta.url);
    preload.searchParams.set('socket', this.#path);
    preload.searchParams.set('token', this.#token);
    return preload;
  }

  enable(): void {
    this.#server.listen(this.#path);
  }

  /** Stops the channel, closes each channel connection, waits until each one has closed, and removes the directory of the socket. */
  override async disable(): Promise<void> {
    await super.disable();
    const closed = this.#server[Symbol.asyncDispose]();
    this.#server.closeAllConnections();
    await closed;
    this.#directory.cleanup();
  }

  async #receive(
    request: AsyncIterable<Uint8Array>,
    response: ServerResponse,
  ): Promise<void> {
    // A child that aborts its request, or ends, closes the channel response before its end: the handler gets the abort in the signal of its request.
    const closed = new AbortController();
    response.on('close', () => {
      if (!response.writableFinished) closed.abort();
    });
    const [head, body] = await readHead<RequestHead>(request);
    const frame = new ChannelFrame(
      new Request(head.url, {
        method: head.method,
        headers: head.headers,
        body: head.body ? body : null,
        duplex: 'half',
        signal: closed.signal,
      }),
      response,
    );
    await this.queue(frame);
    // A frame that no listener answered, as after the disable of the network.
    frame.refuse();
  }
}
