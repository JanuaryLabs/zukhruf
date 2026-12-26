import { setMaxListeners } from 'node:events';
import type {
  ClientRequest,
  IncomingHttpHeaders,
  IncomingMessage,
} from 'node:http';
import { type Duplex, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { compareApiVersions } from './api-version.ts';
import type { AnswerGuard } from './engine-answers.ts';
import {
  ClientDisposedError,
  ConnectionFailedError,
  DockerEngineError,
  DockerError,
  UnsupportedEngineError,
} from './errors.ts';
import type { Filters } from './options.ts';
import type { Transport } from './transport.ts';

/** The query of a request. An array repeats the parameter; `filters` goes to the engine as JSON. */
export type EngineQuery = Record<
  string,
  string | number | boolean | string[] | Filters | undefined
>;

export interface EngineRequestOptions {
  query?: EngineQuery | undefined;
  /** Goes to the engine as JSON. */
  body?: unknown;
  /** Goes to the engine as it is, with its media type, in place of a JSON body. */
  content?:
    { type: string; data: Uint8Array | AsyncIterable<Uint8Array> } | undefined;
  headers?: Record<string, string> | undefined;
  signal?: AbortSignal | undefined;
  /**
   * With false, the request does not keep the process running, from its send to
   * the end of its answer. Required, so that no call can drop the option of its caller.
   */
  ref: boolean | undefined;
}

export interface EngineResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

/** A connection that the engine upgraded to a two-way stream of bytes. */
export interface HijackedConnection {
  /** The output of the engine, then the input to the engine. */
  readonly socket: Duplex;
  /** The bytes of the output that came with the answer, before the first read of the socket. */
  readonly head: Buffer;
  /** Ends the input through the end of input of the transport. The output stays open. */
  endInput(): void;
}

/**
 * A stream that an abort destroys with its reason. Node gives the reason to the
 * reader of the stream. The reason of an abort can be any value, and Node takes
 * any value here, but its types name only an Error.
 */
export interface Abortable {
  destroy(reason: unknown): unknown;
}

/** What #open gives: an answer, or an answer that upgraded the connection. */
type Opened =
  | { response: IncomingMessage; upgrade?: never }
  | { response: IncomingMessage; upgrade: { socket: Duplex; head: Buffer } };

/** The methods of the Engine API that Go's net/http, the transport of the Docker CLI, sends again on a new connection when a kept one closed before the answer (`isReplayable` of Go's net/http). */
const SAFE_METHODS = new Set(['GET', 'HEAD']);

function search(query: EngineQuery | undefined): string {
  const parameters = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const each of value) parameters.append(key, each);
      continue;
    }
    parameters.set(
      key,
      typeof value === 'object' ? JSON.stringify(value) : String(value),
    );
  }
  const text = parameters.toString();
  return text ? `?${text}` : '';
}

/** The message of an error answer of the engine: {"message": "..."}, or the text itself. */
function engineMessage(response: EngineResponse): string {
  const text = response.body.toString('utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    // The answer is not JSON: its text is the message.
    if (error instanceof SyntaxError) return text.trim();
    throw error;
  }
  const message: unknown = Reflect.get(Object(parsed), 'message');
  return typeof message === 'string' ? message : text.trim();
}

/** True for a 2xx status. */
export function isSuccess(response: EngineResponse): boolean {
  return response.status >= 200 && response.status <= 299;
}

/** The JSON body of an answer. A body that the guard refuses throws a DockerError that names what the engine should have sent. */
export function parseBody<Answer>(
  response: EngineResponse,
  isAnswer: AnswerGuard<Answer>,
): Answer {
  const body: unknown = JSON.parse(response.body.toString('utf8'));
  if (!isAnswer(body))
    throw new DockerError(
      `The engine should have answered with ${isAnswer.expected}, but its answer has another shape.`,
    );
  return body;
}

async function readAll(response: IncomingMessage): Promise<Buffer> {
  return Buffer.concat(
    await Array.fromAsync(response, (chunk) => Buffer.from(chunk)),
  );
}

/** Sends requests of the Engine API to one engine. */
export class EngineClient {
  readonly #host: string;
  readonly #transport: Transport;
  readonly #apiVersion: string | undefined;
  /**
   * The bodies of streamed answers and the hijacked connections that are
   * open. After an upgrade, the agent of the transport no longer has the
   * socket, so only this set lets close() reach it.
   */
  readonly #streams: Set<Readable>;
  /** Aborts when close() starts. Its reason is the ClientDisposedError of the disposal. */
  readonly #disposal: AbortController;

  constructor(
    host: string,
    transport: Transport,
    apiVersion?: string,
    streams = new Set<Readable>(),
    disposal = new AbortController(),
  ) {
    this.#host = host;
    this.#transport = transport;
    this.#apiVersion = apiVersion;
    this.#streams = streams;
    this.#disposal = disposal;
    // Each request in flight listens to the disposal, so many concurrent requests are not a leak.
    setMaxListeners(0, disposal.signal);
  }

  /**
   * Throws UnsupportedEngineError before the request when the API version of
   * the client is lower than the one that a call needs. An engine below that
   * version ignores the parameter, so the request must not go.
   */
  requireApiVersion(minimumVersion: string, call: string): void {
    if (
      this.#apiVersion !== undefined &&
      compareApiVersions(this.#apiVersion, minimumVersion) < 0
    ) {
      throw new UnsupportedEngineError(
        this.#host,
        this.#apiVersion,
        minimumVersion,
        call,
      );
    }
  }

  /** The same engine and connections, with the API version in the path of each request. */
  versioned(apiVersion: string): EngineClient {
    return new EngineClient(
      this.#host,
      this.#transport,
      apiVersion,
      this.#streams,
      this.#disposal,
    );
  }

  /**
   * Closes each connection, and resolves when each one is closed. A request
   * in flight, a request that starts after close() started, and an iteration
   * of a stream that is open reject with ClientDisposedError.
   */
  async close(): Promise<void> {
    const error = new ClientDisposedError();
    this.#disposal.abort(error);
    for (const stream of this.#streams) stream.destroy(error);
    this.#streams.clear();
    await this.#transport.close();
  }

  #hold(stream: Readable): void {
    this.#streams.add(stream);
    stream.once('close', () => {
      this.#streams.delete(stream);
    });
  }

  /** Sends a request. A status that is not 2xx rejects with DockerEngineError. */
  async request(
    method: string,
    path: string,
    options: EngineRequestOptions,
  ): Promise<EngineResponse> {
    const response = await this.exchange(method, path, options);
    if (!isSuccess(response)) throw this.error(response, method, path);
    return response;
  }

  /** Sends a request and gives its JSON body, which the guard checks. */
  async json<Answer>(
    method: string,
    path: string,
    isAnswer: AnswerGuard<Answer>,
    options: EngineRequestOptions,
  ): Promise<Answer> {
    return parseBody(await this.request(method, path, options), isAnswer);
  }

  /** Sends a request and gives the answer with each status. */
  async exchange(
    method: string,
    path: string,
    options: EngineRequestOptions,
  ): Promise<EngineResponse> {
    const { response } = await this.#open(method, path, options);
    return {
      status: response.statusCode ?? 0,
      headers: response.headers,
      body: await readAll(response),
    };
  }

  /**
   * Sends a request and gives the body of a 2xx answer as it comes. An abort
   * of the signal rejects the read of the body with its reason. Each other
   * status rejects with DockerEngineError.
   */
  async stream(
    method: string,
    path: string,
    options: EngineRequestOptions,
  ): Promise<IncomingMessage> {
    const { response } = await this.#open(method, path, options);
    const status = response.statusCode ?? 0;
    if (status >= 200 && status <= 299) {
      this.#hold(response);
      return response;
    }
    const body = await readAll(response);
    throw this.error({ status, headers: response.headers, body }, method, path);
  }

  /**
   * Sends a request that the engine upgrades to a hijacked connection, for an
   * attach and for the start of an exec. An answer without an upgrade
   * rejects with DockerEngineError.
   */
  async hijack(
    method: string,
    path: string,
    options: EngineRequestOptions,
  ): Promise<HijackedConnection> {
    const { response, upgrade } = await this.#open(
      method,
      path,
      {
        ...options,
        headers: { ...options.headers, Connection: 'Upgrade', Upgrade: 'tcp' },
      },
      true,
    );
    if (upgrade === undefined) {
      const body = await readAll(response);
      throw this.error(
        { status: response.statusCode ?? 0, headers: response.headers, body },
        method,
        path,
      );
    }
    const { socket, head } = upgrade;
    this.#hold(socket);
    const transport = this.#transport;
    return {
      socket,
      head,
      endInput: () => transport.endInput(socket),
    };
  }

  /** Lets the process exit while the connection of an open stream or of a hijacked connection is open. */
  unref(connection: Duplex): void {
    this.#transport.unref(connection);
  }

  /** The DockerEngineError of an answer that is not 2xx. */
  error(
    response: EngineResponse,
    method: string,
    path: string,
  ): DockerEngineError {
    return new DockerEngineError(engineMessage(response), {
      status: response.status,
      request: { method, path },
    });
  }

  async #open(
    method: string,
    path: string,
    { query, body, content, headers, signal, ref }: EngineRequestOptions,
    upgrades = false,
  ): Promise<Opened> {
    signal?.throwIfAborted();
    const disposal = this.#disposal.signal;
    disposal.throwIfAborted();
    const prefix =
      this.#apiVersion === undefined ? '' : `/v${this.#apiVersion}`;
    const payload =
      body === undefined
        ? content?.data
        : new TextEncoder().encode(JSON.stringify(body));
    const contentType = body === undefined ? content?.type : 'application/json';
    const { promise, resolve, reject } = Promise.withResolvers<Opened>();
    const requestOptions = {
      method,
      path: `${prefix}${path}${search(query)}`,
      headers: {
        ...headers,
        ...(contentType === undefined ? {} : { 'Content-Type': contentType }),
        ...(payload instanceof Uint8Array
          ? { 'Content-Length': payload.byteLength }
          : {}),
      },
    };
    // A request that the engine may get twice without a change: GET and HEAD, as Go's net/http replays them (ADR 0020), with no body that streams.
    const replayable =
      SAFE_METHODS.has(method) &&
      (payload === undefined || payload instanceof Uint8Array);
    let request = this.#transport.request(requestOptions);
    const responses: IncomingMessage[] = [];
    const destroyResponses = (reason: unknown) => {
      const open: readonly Abortable[] = responses;
      for (const response of open) response.destroy(reason);
    };
    const abort = () => {
      reject(signal?.reason);
      request.destroy();
      destroyResponses(signal?.reason);
    };
    // The disposal ends the exchange as an abort of the signal does, with the ClientDisposedError of the disposal.
    const dispose = () => {
      reject(disposal.reason);
      request.destroy();
      destroyResponses(disposal.reason);
    };
    signal?.addEventListener('abort', abort, { once: true });
    disposal.addEventListener('abort', dispose, { once: true });
    const release = () => {
      signal?.removeEventListener('abort', abort);
      disposal.removeEventListener('abort', dispose);
    };
    const send = (sent: ClientRequest) => {
      request = sent;
      if (ref === false) {
        // The agent refs a kept connection before this event, so the unref holds on a new and on a kept one (ADR 0021).
        sent.on('socket', (socket) => this.#transport.unref(socket));
      }
      sent.on('error', (error) => {
        // Node's keep-alive race: the engine closed an idle connection as the agent gave it to this request. The request goes once more, on a new connection, which is never a kept one (ADR 0020).
        if (
          replayable &&
          sent.reusedSocket &&
          responses.length === 0 &&
          Reflect.get(Object(error), 'code') === 'ECONNRESET' &&
          !signal?.aborted &&
          !disposal.aborted
        ) {
          send(this.#transport.requestOnNewConnection(requestOptions));
          return;
        }
        // An error after the answer started is not a connection failure.
        reject(
          responses.length === 0 && this.#transport.isConnectionFailure(error)
            ? new ConnectionFailedError(this.#host, { cause: error })
            : error,
        );
      });
      sent.on('response', (response) => {
        responses.push(response);
        response.once('close', release);
        resolve({ response });
      });
      if (upgrades) {
        // The caller owns the socket after the upgrade, and its signal too.
        sent.on('upgrade', (response, socket, head) => {
          release();
          resolve({ response, upgrade: { socket, head } });
        });
      }
      if (payload === undefined || payload instanceof Uint8Array) {
        sent.end(payload);
      } else {
        // A body that comes as a stream goes with chunked encoding, at the pace of the connection.
        pipeline(Readable.from(payload), sent).catch((error: unknown) => {
          sent.destroy(Error.isError(error) ? error : undefined);
        });
      }
    };
    send(request);
    try {
      return await promise;
    } catch (error) {
      release();
      throw error;
    }
  }
}
