/**
 * A stand-in engine for fault-injection tests: an HTTP server on a Unix
 * socket of its own that forwards each request to a local engine. A test
 * points a runner at `host` and holds, delays or refuses chosen requests.
 */
import { once } from 'node:events';
import {
  type IncomingMessage,
  type Server,
  type ServerResponse,
  createServer,
  request as forward,
} from 'node:http';
import { type Socket, connect } from 'node:net';
import { join } from 'node:path';
import { type Duplex, pipeline } from 'node:stream';

import { Cond, Latch } from '@zukhruf/async';
import { type TemporaryDirectory, TemporaryFiles, isErrno } from '@zukhruf/fs';

/** A request that reached the proxy whole. `path` has no API version and no query. */
interface ProxiedRequest {
  method: string;
  path: string;
  /** The body as UTF-8, such as the JSON of a create; empty when the request has none. */
  body: string;
}

/**
 * Runs before the proxy forwards a matching request: await to hold or delay
 * it, throw to refuse it. `left` aborts when the response ends before its
 * answer is complete: the client closed its connection, as a client does at
 * the abort of its signal, or the proxy destroyed the response because the
 * engine died or the proxy closed.
 */
type Intercept = (request: ProxiedRequest, left: AbortSignal) => unknown;

const unversioned = (url: string): string =>
  new URL(url, 'http://engine').pathname.replace(/^\/v\d+\.\d+(?=\/)/, '');

/**
 * The body of `request`, or undefined when its client left before it sent the
 * whole body: Node then aborts the read with ECONNRESET, and the request never
 * reaches the engine.
 */
async function body(request: IncomingMessage): Promise<Buffer[] | undefined> {
  try {
    return await Array.fromAsync<Buffer>(request);
  } catch (error) {
    if (isErrno(error, 'ECONNRESET')) return undefined;
    throw error;
  }
}

/** The method and the path of a request that a server got, which has both. */
function requestLine({ method, url }: IncomingMessage): {
  method: string;
  path: string;
} {
  if (method === undefined || url === undefined)
    throw new Error('The request has no method or no URL.');
  return { method, path: unversioned(url) };
}

export class EngineProxy implements AsyncDisposable {
  /** The Unix socket of the local engine that the proxy forwards to. */
  readonly #engine: string;
  readonly #directory: TemporaryDirectory;
  readonly #intercepts: {
    method: string;
    path: string | RegExp;
    intercept: Intercept;
  }[] = [];
  readonly #sockets = new Set<Socket | Duplex>();
  /** The intercepted requests that the engine has not answered yet. */
  #unanswered = 0;
  /** Broadcasts when the engine answers an intercepted request. */
  readonly #answers = new Cond();
  readonly #server: Server;
  /** Each request in the order its whole body arrived, also the ones refused. */
  readonly requests: ProxiedRequest[] = [];

  private constructor(engine: string, directory: TemporaryDirectory) {
    this.#engine = engine;
    this.#directory = directory;
    this.#server = createServer({ requestTimeout: 0 }, (request, response) => {
      void this.#forward(request, response);
    });
    this.#server.on('connection', (socket) => this.#track(socket));
    this.#server.on('upgrade', (request, socket, head) => {
      void this.#upgrade(request, socket, head);
    });
  }

  /** Starts a proxy to the engine at `engine`, a `unix://` host. */
  static async start(engine: string): Promise<EngineProxy> {
    if (!engine.startsWith('unix://'))
      throw new Error(`The engine proxy forwards to unix:// only: ${engine}`);
    const proxy = new EngineProxy(
      engine.slice('unix://'.length),
      await new TemporaryFiles().directory('zukhruf-proxy-'),
    );
    proxy.#server.listen(proxy.#path);
    await once(proxy.#server, 'listening');
    return proxy;
  }

  get #path(): string {
    return join(this.#directory.path, 'engine.sock');
  }

  /** The host to put in DOCKER_HOST. */
  get host(): string {
    return `unix://${this.#path}`;
  }

  /** Runs `intercept` before each request with this method and path. A RegExp path matches a path that has an ID, such as `/containers/<id>/start`. */
  intercept(method: string, path: string | RegExp, intercept: Intercept): void {
    this.#intercepts.push({ method, path, intercept });
  }

  /**
   * Holds the first request with this method and path that `when` accepts,
   * until release(). `reached` resolves with that request when it arrives,
   * and `left` when its response then ends before its answer is complete: the
   * client closed its connection, or the engine died or the proxy closed.
   */
  hold(
    method: string,
    path: string | RegExp,
    when: (request: ProxiedRequest) => boolean | Promise<boolean>,
  ): {
    reached: Promise<ProxiedRequest>;
    left: Promise<void>;
    release(): void;
  } {
    const reached = Promise.withResolvers<ProxiedRequest>();
    const left = new Latch();
    const release = new Latch();
    let held = false;
    const isHeld = () => held;
    this.intercept(method, path, async (request, signal) => {
      if (isHeld() || !(await when(request))) return;
      // Another request can be held while `when` looked at this one.
      if (isHeld()) return;
      held = true;
      reached.resolve(request);
      void (signal.aborted ? Promise.resolve() : once(signal, 'abort')).then(
        () => left.open(),
      );
      await release.wait();
    });
    return {
      reached: reached.promise,
      left: left.wait(),
      release: () => release.open(),
    };
  }

  /** Stops listening and ends every open connection: the engine is gone. */
  async close(): Promise<void> {
    const closed = new Promise<void>((resolve) => {
      this.#server.close(() => resolve());
    });
    for (const socket of this.#sockets) socket.destroy();
    await closed;
  }

  /** Waits until the engine answers each intercepted request, then closes. */
  async [Symbol.asyncDispose](): Promise<void> {
    while (this.#unanswered > 0)
      await this.#answers.wait({ signal: undefined });
    if (this.#server.listening) await this.close();
    await this.#directory.cleanup();
  }

  #track(socket: Socket | Duplex): void {
    this.#sockets.add(socket);
    socket.once('close', () => {
      this.#sockets.delete(socket);
    });
  }

  async #forward(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    // Read the whole body first: a held request reaches the engine even
    // after its client is gone, as one that the engine already received.
    const chunks = await body(request);
    if (chunks === undefined) {
      response.destroy();
      return;
    }
    const proxied = {
      ...requestLine(request),
      body: Buffer.concat(chunks).toString('utf8'),
    };
    this.requests.push(proxied);
    const matching = this.#intercepts.filter(
      ({ method, path }) =>
        method === proxied.method &&
        (typeof path === 'string'
          ? path === proxied.path
          : path.test(proxied.path)),
    );
    const left = new AbortController();
    if (response.destroyed) left.abort();
    response.once('close', () => {
      if (!response.writableFinished) left.abort();
    });
    let pending = matching.length > 0;
    if (pending) this.#unanswered += 1;
    const answered = () => {
      if (!pending) return;
      pending = false;
      this.#unanswered -= 1;
      this.#answers.broadcast();
    };
    try {
      for (const { intercept } of matching)
        await intercept(proxied, left.signal);
    } catch (error) {
      answered();
      response.writeHead(502).end(String(error));
      return;
    }
    // A connection of its own for each request: a pooled connection of Node's
    // global agent is shared with each other proxy of this process, and the
    // close() of one would end the requests of the others on it.
    const upstream = forward({
      agent: false,
      socketPath: this.#engine,
      method: request.method,
      path: request.url,
      headers: request.headers,
    });
    upstream.on('socket', (socket) => this.#track(socket));
    upstream.once('close', answered);
    // A client that left ends its long poll, such as a wait. The engine
    // keeps an intercepted request until it answers: it already has it.
    if (matching.length === 0)
      response.once('close', () => {
        upstream.destroy();
      });
    upstream.on('response', (answer) => {
      // pipeline() throws on a response that its client already closed.
      if (response.destroyed) {
        answer.destroy();
        return;
      }
      response.writeHead(answer.statusCode ?? 502, answer.rawHeaders);
      // The engine sends the headers of a long poll, such as a wait, before
      // its body, and the Docker CLI waits for them.
      response.flushHeaders();
      // The body of a long poll can have no end of its own, so the answer ends
      // with its client. An engine that dies ends the response, and the client
      // sees that as its error, so the callback has nothing to report.
      pipeline(answer, response, () => {});
    });
    upstream.on('error', () => {
      response.destroy();
    });
    upstream.end(Buffer.concat(chunks));
  }

  /** Pipes a hijacked connection, such as an attach or an exec, raw. */
  async #upgrade(
    request: IncomingMessage,
    client: Duplex,
    head: Buffer,
  ): Promise<void> {
    // Node gives the body of the upgrade request, such as the JSON of an
    // exec start, to the request, and only the bytes after it to `head`.
    const chunks = await body(request);
    if (chunks === undefined) {
      client.destroy();
      return;
    }
    this.requests.push({
      ...requestLine(request),
      body: Buffer.concat(chunks).toString('utf8'),
    });
    const engine = connect(this.#engine);
    this.#track(engine);
    const headers: string[] = [];
    // The names are at the even places, each with its value after it.
    for (const [index, name] of request.rawHeaders.entries())
      if (index % 2 === 0)
        headers.push(`${name}: ${String(request.rawHeaders[index + 1])}`);
    engine.write(
      `${String(request.method)} ${String(request.url)} HTTP/${request.httpVersion}\r\n${headers.join('\r\n')}\r\n\r\n`,
    );
    engine.write(Buffer.concat([...chunks, head]));
    client.on('error', () => {
      engine.destroy();
    });
    engine.on('error', () => {
      client.destroy();
    });
    client.pipe(engine).pipe(client);
  }
}
