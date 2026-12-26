import {
  type Duplex,
  PassThrough,
  type Readable,
  type Writable,
} from 'node:stream';
import { finished } from 'node:stream/promises';

import ssh2, {
  type AuthContext,
  type ClientInfo,
  type Connection,
  type KeyboardAuthContext,
  type Session as ProtocolSession,
  type PseudoTtyInfo,
  type PublicKeyAuthContext,
  type ServerChannel,
} from 'ssh2';

import { Future, Latch, Lock, SemaphoreSlim } from '@zukhruf/async';

import { splitHostPort } from './address.ts';
import { ServerChannelStream } from './channel-stream.ts';
import { isErrno } from './errno.ts';
import { type PrivateKey, protocolKeyOf } from './private-key.ts';
import type { Prompt } from './prompt.ts';
import { PublicKey } from './public-key.ts';
import { SessionOutput } from './session-output.ts';
import {
  type SignalName,
  type TerminalModes,
  type WindowSize,
  isSignalOrVendorName,
} from './session.ts';
import { onAlgorithmMismatch } from './ssh2-algorithm-negotiation.ts';
import {
  type GlobalAnswer,
  SessionReplies,
  commandChannel,
  dropCommandChannel,
  exitCommandChannel,
  halfClosing,
  onGlobalRequest,
  openCommandChannel,
  parseTerminalModes,
  removeKeepalive,
  uint32,
} from './ssh2-server-channel.ts';

/**
 * Go's ssh.ServerConfig. No clock: the server waits on no timer, and the signal of ServerConn.handshake bounds a slow handshake.
 *
 * Each auth callback returns to allow the attempt and throws to refuse it, as Go's callback returns a nil or a non-nil error. The error that it throws is the entry of that attempt in ServerAuthError, and the client can try again. The return type has no boolean: a callback that returns `false` does not compile.
 */
export interface ServerConfig {
  readonly hostKeys: readonly PrivateKey[];
  /** Go's PublicKeyCallback. A query of the client without a signature (RFC 4252 §7) that the callback allows gets SSH_MSG_USERAUTH_PK_OK. */
  readonly publicKey?: (user: string, key: PublicKey) => void | Promise<void>;
  /** Go's PasswordCallback. */
  readonly password?: (user: string, password: string) => void | Promise<void>;
  /** Go's KeyboardInteractiveCallback. */
  readonly keyboardInteractive?: (
    user: string,
    ask: (prompts: readonly Prompt[]) => Promise<readonly string[]>,
  ) => void | Promise<void>;
  /**
   * Answers a global request (RFC 4254 §4) that is no forwarding request, such as one of a vendor: its request name and its request-specific data. What it returns is the data of SSH_MSG_REQUEST_SUCCESS; `new Uint8Array()` is a success with no data. What it throws refuses the request, and is reported nowhere. When the client wants no reply, the server drops both. Without the callback, the server refuses each such request.
   *
   * It never gets a forwarding request, which ServerConn.requests() gives as a `GlobalRequest`: that type is only for those. It never gets a keepalive, such as keepalive@openssh.com, no-more-sessions@openssh.com or hostkeys-00@openssh.com: the server answers these itself.
   *
   * One call runs at a time, in the order of the requests. While a request that wants a reply waits for its call, so does the answer to each later request, a keepalive too, and a client that sends keepalives then ends the connection. The server refuses a request that comes while 16 have no result yet, the running one included. The calls still run after the client left, and their results are dropped.
   */
  readonly globalRequest?: (
    user: string,
    name: string,
    payload: Uint8Array,
  ) => Uint8Array | Promise<Uint8Array>;
}

/**
 * The client closed the connection during the user authentication. `errors` has the error of each failed attempt, in order: `ssh: no auth passed yet` for the `none` request that a client sends first, the error that a callback threw, `ssh: <method> auth not configured` for a method with no callback, and `ssh: unknown method "<method>"`. Go's ssh.ServerAuthError, whose `Errors` is `errors` (x/crypto/ssh server.go:575-591, :709-713).
 */
export class ServerAuthError extends AggregateError {
  constructor(errors: readonly unknown[]) {
    // A callback can throw a value that is not an Error.
    const messages = errors.map((error) =>
      Error.isError(error) ? error.message : String(error),
    );
    super(errors, `[${messages.join(', ')}]`);
    this.name = 'ServerAuthError';
  }
}

export type IncomingChannel =
  | { readonly type: 'session'; accept(): ServerSession; reject(): void }
  | {
      readonly type: 'direct-tcpip';
      readonly address: string;
      readonly origin: string;
      accept(): Duplex;
      reject(): void;
    }
  | {
      readonly type: 'direct-streamlocal@openssh.com';
      readonly path: string;
      accept(): Duplex;
      reject(): void;
    };

/** A forwarding request. Each other global request goes to `globalRequest` of ServerConfig. */
export type GlobalRequest =
  | {
      readonly type: 'tcpip-forward';
      readonly address: string;
      /** port: the port that the server bound, when the address asked for port 0 (RFC 4254 §7.1). */
      accept(port?: number): void;
      reject(): void;
    }
  | {
      readonly type: 'cancel-tcpip-forward';
      readonly address: string;
      accept(): void;
      reject(): void;
    }
  | {
      readonly type:
        | 'streamlocal-forward@openssh.com'
        | 'cancel-streamlocal-forward@openssh.com';
      readonly path: string;
      accept(): void;
      reject(): void;
    };

export type SessionRequest =
  | {
      readonly type: 'env';
      readonly name: string;
      readonly value: string;
      accept(): void;
      reject(): void;
    }
  | {
      readonly type: 'pty-req';
      readonly term: string;
      readonly size: WindowSize;
      readonly modes: TerminalModes;
      accept(): void;
      reject(): void;
    }
  | { readonly type: 'window-change'; readonly size: WindowSize }
  | {
      readonly type: 'signal';
      readonly name: SignalName | `${string}@${string}`;
    }
  | {
      readonly type: 'exec';
      readonly command: string;
      accept(): void;
      reject(): void;
    }
  | {
      readonly type: 'shell' | 'auth-agent-req@openssh.com';
      accept(): void;
      reject(): void;
    };

/** The server side of one connection, after its handshake. Go's ssh.ServerConn. */
export class ServerConn implements AsyncDisposable {
  readonly user: string;
  readonly clientVersion: string;
  readonly #connection: Connection;
  readonly #transport: Duplex;
  readonly #channels: Inbox<IncomingChannel>;
  readonly #requests: AsyncIterable<GlobalRequest>;
  readonly #closed: Latch;

  private constructor(attached: Attached, user: string) {
    this.#connection = attached.connection;
    this.#transport = attached.transport;
    this.#channels = attached.channels;
    this.#requests = attached.requests;
    this.#closed = attached.closed;
    this.clientVersion = attached.clientVersion;
    this.user = user;
  }

  /** Go's ssh.NewServerConn. */
  static async handshake(
    transport: Duplex,
    config: ServerConfig,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<ServerConn> {
    options.signal?.throwIfAborted();
    const server = new ssh2.Server({
      hostKeys: config.hostKeys.map((key) => ({ key: protocolKeyOf(key) })),
    });
    const ready = Promise.withResolvers<ServerConn>();
    const fail = (error: unknown): void => {
      ready.reject(error);
      transport.destroy();
    };
    const onAbort = (): void => fail(options.signal?.reason);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const authentication = new Authentication(config);
    const closedBeforeAuthentication = (): void =>
      fail(new Error('ssh: the client closed the connection'));
    // Go returns ServerAuthError for an EOF in its loop of user
    // authentication (x/crypto/ssh server.go:709-713).
    const closedDuringAuthentication = (): void =>
      fail(new ServerAuthError(authentication.errors));
    transport.once('close', closedBeforeAuthentication);

    server.once('connection', (connection: Connection, info: ClientInfo) => {
      const attached = attach(
        connection,
        transport,
        info,
        config,
        authentication,
      );
      // Go's NewServerConn returns the error of its handshake as it is, with
      // no prefix (x/crypto/ssh server.go:382-386).
      onAlgorithmMismatch(connection, fail);
      connection.on('error', fail);
      connection.once('authentication', () => {
        transport.off('close', closedBeforeAuthentication);
        transport.once('close', closedDuringAuthentication);
      });
      // decide rejects only for a signature that does not verify.
      connection.on('authentication', (context: AuthContext) => {
        authentication.decide(context).catch(fail);
      });
      connection.once('ready', () => {
        ready.resolve(new ServerConn(attached, authentication.user));
      });
    });
    // @types/ssh2 types the socket as net.Socket; ssh2 reads only its stream
    // members, and guards setNoDelay (ssh2 1.17.0 server.js:1325).
    const accepting: { injectSocket(transport: Duplex): void } = server;
    accepting.injectSocket(transport);
    try {
      return await ready.promise;
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
      transport.off('close', closedBeforeAuthentication);
      transport.off('close', closedDuringAuthentication);
    }
  }

  /** Go's <-chan NewChannel. */
  channels(): AsyncIterable<IncomingChannel> {
    return this.#channels.values;
  }

  /** Go's <-chan *Request, for the forwarding requests. The end of the loop refuses each request that still waits for the loop, and each later one, as Go's DiscardRequests does for a host that starts it. */
  requests(): AsyncIterable<GlobalRequest> {
    return this.#requests;
  }

  /** forwarded-tcpip, for a tcpip-forward that the server accepted: address is the listened address, origin host:port of the peer. */
  forward(network: 'tcp', address: string, origin: string): Promise<Duplex>;
  /** forwarded-streamlocal@openssh.com, for a streamlocal-forward that the server accepted. It carries no origin. */
  forward(network: 'unix', path: string): Promise<Duplex>;
  async forward(
    network: 'tcp' | 'unix',
    address: string,
    origin?: string,
  ): Promise<Duplex> {
    const opened = Promise.withResolvers<Duplex>();
    const done = (error: Error | undefined, channel: ServerChannel): void => {
      if (error) opened.reject(error);
      else {
        opened.resolve(
          streamChannel(channel, this.#connection, this.#transport),
        );
      }
    };
    if (network === 'unix') {
      this.#connection.openssh_forwardOutStreamLocal(address, done);
    } else {
      const bound = splitHostPort(address);
      const peer = splitHostPort(origin ?? '');
      this.#connection.forwardOut(
        bound.host,
        bound.port,
        peer.host,
        peer.port,
        done,
      );
    }
    return opened.promise;
  }

  async close(): Promise<void> {
    this.#transport.once('finish', () => {
      this.#transport.destroy();
    });
    this.#connection.end();
    await this.#closed.wait();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

interface Attached {
  readonly connection: Connection;
  readonly transport: Duplex;
  readonly clientVersion: string;
  readonly channels: Inbox<IncomingChannel>;
  readonly requests: AsyncIterable<GlobalRequest>;
  readonly closed: Latch;
}

/** host:port, with the brackets of an IPv6 host, as Go's net.JoinHostPort. */
function joinHostPort(host: string, port: number): string {
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
}

/** The stream of a channel that is not a session. Its end sends EOF, and a write that the client did not take before it left fails. */
function streamChannel(
  channel: ServerChannel,
  connection: Connection,
  transport: Duplex,
): Duplex {
  const stream = new ServerChannelStream(halfClosing(channel));
  // Node throws the error of a stream with no listener. A client that leaves
  // must not end the server, and the write, a pipeline and finished() still
  // get the error.
  stream.on('error', () => {});
  const channelClosed = (): void => stream.channelClosed();
  // At CHANNEL_CLOSE, ssh2 1.17.0 ends the stderr of a server's channel at once
  // (onCHANNEL_CLOSE in utils.js), but it emits the close of the channel only
  // once all its data is read. The host cannot end this stderr: only a session
  // gives it one.
  channel.stderr.once('finish', channelClosed);
  if (transport.closed) {
    // ssh2 ends only the channels that were open when the connection closed.
    channel.push(null);
    channelClosed();
  } else {
    // The finish comes a tick later: too late for a write in the host's own close
    // listener of the socket, which would report success.
    connection.once('close', channelClosed);
    // A connection can outlive any number of its channels.
    stream.once('close', () => {
      connection.off('close', channelClosed);
    });
  }
  return stream;
}

/** Listens for the channels and the global requests from the start, so that none comes before a listener. */
function attach(
  connection: Connection,
  transport: Duplex,
  info: ClientInfo,
  { globalRequest }: ServerConfig,
  authentication: Authentication,
): Attached {
  removeKeepalive(connection);
  parseTerminalModes(connection);
  // Each open channel listens for the close, and the client sets their number.
  connection.setMaxListeners(0);
  const channels = new Inbox<IncomingChannel>();
  const requests = new Inbox<GlobalRequest>();
  const answerInTurn = oneAtATime();
  const closed = new Latch();
  connection.once('close', () => {
    channels.end();
    requests.end();
    closed.open();
  });
  connection.on('session', (accept, reject) => {
    channels.push(
      {
        type: 'session',
        accept: () => sessions.construct(connection, accept(), closed),
        reject,
      },
      reject,
    );
  });
  connection.on('tcpip', (accept, reject, request) => {
    channels.push(
      {
        type: 'direct-tcpip',
        address: joinHostPort(request.destIP, request.destPort),
        origin: joinHostPort(request.srcIP, request.srcPort),
        accept: () => streamChannel(accept(), connection, transport),
        reject,
      },
      reject,
    );
  });
  connection.on('openssh.streamlocal', (accept, reject, request) => {
    channels.push(
      {
        type: 'direct-streamlocal@openssh.com',
        path: request.socketPath,
        accept: () => streamChannel(accept(), connection, transport),
        reject,
      },
      reject,
    );
  });
  onGlobalRequest(connection, (name, data, answer) => {
    const reject = (): void => answer.reject();
    if (Buffer.isBuffer(data)) {
      if (globalRequest === undefined) reject();
      else {
        void answerInTurn(answer, () =>
          globalRequest(authentication.user, name, data),
        );
      }
      return;
    }
    if ('socketPath' in data) {
      if (
        name === 'streamlocal-forward@openssh.com' ||
        name === 'cancel-streamlocal-forward@openssh.com'
      ) {
        requests.push(
          {
            type: name,
            path: data.socketPath,
            accept: () => answer.accept(),
            reject,
          },
          reject,
        );
        return;
      }
    } else if (name === 'tcpip-forward') {
      requests.push(
        {
          type: name,
          address: joinHostPort(data.bindAddr, data.bindPort),
          accept: (port) =>
            answer.accept(
              data.bindPort === 0 && port !== undefined
                ? uint32(port)
                : undefined,
            ),
          reject,
        },
        reject,
      );
      return;
    } else if (name === 'cancel-tcpip-forward') {
      requests.push(
        {
          type: name,
          address: joinHostPort(data.bindAddr, data.bindPort),
          accept: () => answer.accept(),
          reject,
        },
        reject,
      );
      return;
    }
    reject();
  });
  return {
    connection,
    transport,
    clientVersion: info.header.identRaw,
    channels,
    requests: refusedAfterTheLoop(requests),
    closed,
  };
}

type Method = 'publickey' | 'password' | 'keyboard-interactive';

/** Go's authErr of one attempt: nil, or the error that refused it. */
type Outcome =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly error: unknown };

const allowed: Outcome = { allowed: true };

function refused(error: unknown): Outcome {
  return { allowed: false, error };
}

/** Runs a callback of ServerConfig: it allows the attempt when it returns, and refuses it with what it throws. */
async function consult(callback: () => void | Promise<void>): Promise<Outcome> {
  try {
    await callback();
    return allowed;
  } catch (error) {
    return refused(error);
  }
}

/** Answers each authentication request of the client from the callbacks of ServerConfig, as Go's serverAuthenticate (x/crypto/ssh server.go:660-1000). */
class Authentication {
  readonly #config: ServerConfig;
  readonly #methods: readonly Method[];
  /** Go's authErrs. */
  readonly #errors: unknown[] = [];
  #user = '';

  constructor(config: ServerConfig) {
    this.#config = config;
    const offered: [Method, unknown][] = [
      ['publickey', config.publicKey],
      ['password', config.password],
      ['keyboard-interactive', config.keyboardInteractive],
    ];
    this.#methods = offered
      .filter(([, callback]) => callback !== undefined)
      .map(([method]) => method);
  }

  get user(): string {
    return this.#user;
  }

  /** The error of each failed attempt, in order. */
  get errors(): readonly unknown[] {
    return this.#errors;
  }

  /** Rejects for a signature that does not verify, which ends the handshake, as in Go (server.go:893-895). */
  async decide(context: AuthContext): Promise<void> {
    const outcome = await this.#attempt(context);
    if (outcome.allowed) {
      this.#user = context.username;
      context.accept();
    } else {
      this.#errors.push(outcome.error);
      context.reject([...this.#methods]);
    }
  }

  async #attempt(context: AuthContext): Promise<Outcome> {
    const { publicKey, password, keyboardInteractive } = this.#config;
    switch (context.method) {
      case 'none':
        // Go's ErrNoAuth (server.go:627).
        return refused(new Error('ssh: no auth passed yet'));
      case 'password':
        if (password === undefined) {
          return refused(new Error('ssh: password auth not configured'));
        }
        return consult(() => password(context.username, context.password));
      case 'keyboard-interactive':
        if (keyboardInteractive === undefined) {
          return refused(
            new Error('ssh: keyboard-interactive auth not configured'),
          );
        }
        return consult(() =>
          keyboardInteractive(context.username, (prompts) =>
            ask(context, prompts),
          ),
        );
      case 'publickey': {
        if (publicKey === undefined) {
          return refused(new Error('ssh: publickey auth not configured'));
        }
        const outcome = await consult(() =>
          publicKey(context.username, PublicKey.parse(context.key.data)),
        );
        // A query without a signature only asks whether the key is allowed
        // (RFC 4252 §7): its accept sends SSH_MSG_USERAUTH_PK_OK.
        if (context.signature !== undefined && !verifies(context)) {
          // The text of Go's ed25519 and ECDSA Verify (keys.go:669, :767).
          throw new Error('ssh: signature did not verify');
        }
        return outcome;
      }
      default:
        return refused(
          new Error(`ssh: unknown method ${JSON.stringify(context.method)}`),
        );
    }
  }
}

/** RFC 4256 §3.2-3.4: one SSH_MSG_USERAUTH_INFO_REQUEST and its response. */
function ask(
  context: KeyboardAuthContext,
  prompts: readonly Prompt[],
): Promise<readonly string[]> {
  const answered = Promise.withResolvers<readonly string[]>();
  context.prompt(
    prompts.map(({ prompt, echo }) => ({ prompt, echo })),
    (answers: string[] | Error) => {
      if (Error.isError(answers)) answered.reject(answers);
      else answered.resolve(answers);
    },
  );
  return answered.promise;
}

/**
 * ssh2's server leaves the signature of a publickey request to the caller
 * (ssh2 1.17.0 server.js:1095, PKAuthContext).
 */
function verifies(context: PublicKeyAuthContext): boolean {
  const { blob, signature, hashAlgo } = context;
  if (blob === undefined || signature === undefined) return false;
  const key = ssh2.utils.parseKey(context.key.data);
  if (Error.isError(key)) return false;
  // ssh2 gives back the Error of a signature it cannot check, which @types/ssh2
  // leaves out, and an Error is truthy.
  const verified: unknown = key.verify(blob, signature, hashAlgo);
  return verified === true;
}

/** An unbounded queue that one reader drains with for await, as a buffered Go channel. */
class Inbox<T> {
  readonly values: ReadableStream<T>;
  readonly #controller: { current?: ReadableStreamDefaultController<T> } = {};

  constructor() {
    this.values = new ReadableStream<T>({
      start: (controller) => {
        this.#controller.current = controller;
      },
    });
  }

  /** Calls `refuse` when the reader is gone, or the queue ended. */
  push(value: T, refuse: () => void): void {
    try {
      this.#controller.current?.enqueue(value);
    } catch {
      refuse();
    }
  }

  end(): void {
    try {
      this.#controller.current?.close();
    } catch (error) {
      // The reader cancelled the queue, or it ended already.
      if (!isErrno(error, 'ERR_INVALID_STATE')) throw error;
    }
  }
}

/** Go's chanSize, the global requests that wait for a busy host (x/crypto/ssh handshake.go:28). Go then stops to read the connection; this server refuses one more. */
const maxUnfinishedCalls = 16;

/** Answers each request with the result of its call: the data that it returns, or a failure when it throws. One call runs at a time, in the order of the requests. */
function oneAtATime(): (
  answer: GlobalAnswer,
  call: () => Uint8Array | Promise<Uint8Array>,
) => Promise<void> {
  const places = new SemaphoreSlim(maxUnfinishedCalls);
  const running = new Lock();
  return async (answer, call) => {
    using place = places.tryAcquire();
    if (place === undefined) {
      answer.reject();
      return;
    }
    // No await before a call gives a promise: ssh2 hands over the requests of one segment in one go, and an await keeps the place of each until the last one came.
    using _turn =
      running.tryAcquire() ?? (await running.acquire({ signal: undefined }));
    try {
      const result = call();
      answer.accept(
        Buffer.from(result instanceof Uint8Array ? result : await result),
      );
    } catch {
      answer.reject();
    }
  };
}

/** Gives the requests of the inbox to one loop, each when the loop asks for it. The end of the loop refuses the rest: a request with no answer holds back the answer to each later one (RFC 4254 §4). */
function refusedAfterTheLoop(
  inbox: Inbox<GlobalRequest>,
): AsyncIterable<GlobalRequest> {
  const waiting = inbox.values.values();
  return new ReadableStream<GlobalRequest>(
    {
      async pull(controller) {
        const next = await waiting.next();
        if (next.done === true) controller.close();
        else controller.enqueue(next.value);
      },
      async cancel() {
        inbox.end();
        for await (const request of waiting) request.reject();
      },
    },
    // A request in the buffer of this stream is lost when the loop ends.
    { highWaterMark: 0 },
  );
}

const sessions: {
  construct: (
    connection: Connection,
    session: ProtocolSession,
    closed: Latch,
  ) => ServerSession;
} = {
  construct: () => {
    throw new Error('ssh: the ServerSession class has not loaded');
  },
};

function windowSize(info: {
  readonly rows: number;
  readonly cols: number;
  readonly width: number;
  readonly height: number;
}): WindowSize {
  return {
    rows: info.rows,
    columns: info.cols,
    width: info.width,
    height: info.height,
  };
}

/** A session channel that the server accepted. */
export class ServerSession {
  static {
    sessions.construct = (connection, session, closed) =>
      new ServerSession(connection, session, closed);
  }

  readonly stdin: Readable;
  readonly stdout: Writable;
  readonly stderr: Writable;
  readonly #connection: Connection;
  readonly #session: ProtocolSession;
  readonly #requests = new Inbox<SessionRequest>();
  /** The channel of the accepted exec or shell request. */
  readonly #command = new Future<ServerChannel>();
  readonly #outputsEnded: Future<void>;
  readonly #closed = new Latch();

  private constructor(
    connection: Connection,
    session: ProtocolSession,
    connectionClosed: Latch,
  ) {
    this.#connection = connection;
    this.#session = session;
    const stdin = new PassThrough();
    this.stdin = stdin;
    const stdout = new SessionOutput(() => this.#command.wait());
    const stderr = new SessionOutput(async () => {
      const channel = await this.#command.wait();
      return channel.stderr;
    });
    this.stdout = stdout;
    this.stderr = stderr;
    // EOF follows the end of both stdout and stderr, as sshd sends it: no
    // extended data may follow EOF.
    this.#outputsEnded = Future.run(async () => {
      const [channel] = await Promise.all([
        this.#command.wait(),
        finished(stdout),
        finished(stderr),
      ]);
      channel.eof();
    });
    // The channel ends stdin after its last data, which can wait there when the
    // session closes. A session that closes before a command has no data.
    void this.#command.wait().then(
      (channel) => channel.pipe(stdin),
      () => stdin.end(),
    );
    const close = (): void => {
      this.#requests.end();
      // The client left, so a command that the server did not answer yet needs
      // no answer: its session ends as that of an accepted one does.
      const channel = commandChannel(session);
      if (channel) this.#command.resolve(channel);
      else {
        this.#command.reject(
          new Error(
            'ssh: exit() needs an exec or shell request that the server accepted',
          ),
        );
      }
      stdout.channelClosed();
      stderr.channelClosed();
      this.#closed.open();
    };
    session.once('close', close);
    void connectionClosed.wait().then(close);
    this.#listen();
  }

  requests(): AsyncIterable<SessionRequest> {
    return this.#requests.values;
  }

  /** Sends exit-status, or exit-signal, and closes the channel. When stdout or stderr failed, such as with `ssh: the channel is closed` for a client that left before it took the output, it closes the channel with no status and rejects with that error. */
  async exit(
    status:
      | number
      | {
          readonly signal: SignalName | `${string}@${string}`;
          readonly coreDumped?: boolean;
          readonly errorMessage?: string;
        },
  ): Promise<void> {
    const channel = await this.#command.wait();
    this.stdout.end();
    this.stderr.end();
    try {
      await this.#outputsEnded.wait();
    } catch (error) {
      channel.close();
      throw error;
    }
    exitCommandChannel(
      this.#connection,
      this.#session,
      channel,
      typeof status === 'number'
        ? status
        : {
            signal: status.signal,
            coreDumped: status.coreDumped ?? false,
            errorMessage: status.errorMessage ?? '',
          },
    );
    await this.#closed.wait();
  }

  #listen(): void {
    const session = this.#session;
    const replies = new SessionReplies(this.#connection, session);
    const deliver = (
      request: SessionRequest,
      reply: (success: boolean) => void,
    ): void => this.#requests.push(request, () => reply(false));
    // ssh2 gives a reject function only when the client wants a reply.
    const slot = (reject: (() => void) | undefined) =>
      replies.reserve(reject !== undefined);

    session.on('env', (_accept, reject, info) => {
      const reply = slot(reject);
      deliver(
        {
          type: 'env',
          name: info.key,
          value: info.val,
          accept: () => reply(true),
          reject: () => reply(false),
        },
        reply,
      );
    });
    // The modes come from parseTerminalModes, also those that ssh2 cannot name.
    session.on('pty', (_accept, reject, info: PseudoTtyInfo) => {
      const reply = slot(reject);
      deliver(
        {
          type: 'pty-req',
          term: info.term,
          size: windowSize(info),
          modes: Object.fromEntries(
            Object.entries(info.modes).filter(
              (entry): entry is [string, number] => entry[1] !== undefined,
            ),
          ),
          accept: () => reply(true),
          reject: () => reply(false),
        },
        reply,
      );
    });
    session.on('window-change', (_accept, reject, info) => {
      const reply = slot(reject);
      deliver({ type: 'window-change', size: windowSize(info) }, reply);
      reply(true);
    });
    session.on('signal', (_accept, reject, info) => {
      const reply = slot(reject);
      const { name } = info;
      if (!isSignalOrVendorName(name)) {
        reply(false);
        return;
      }
      deliver({ type: 'signal', name }, reply);
      reply(true);
    });
    session.on('auth-agent', (_accept, reject) => {
      const reply = slot(reject);
      deliver(
        {
          type: 'auth-agent-req@openssh.com',
          accept: () => reply(true),
          reject: () => reply(false),
        },
        reply,
      );
    });
    const command = (
      reject: (() => void) | undefined,
      request: (answer: { accept(): void; reject(): void }) => SessionRequest,
    ): void => {
      const reply = slot(reject);
      const channel = openCommandChannel(this.#connection, session);
      if (channel === undefined) {
        reply(false);
        return;
      }
      const refuse = (): void => {
        dropCommandChannel(session);
        reply(false);
      };
      deliver(
        request({
          accept: () => {
            reply(true);
            this.#command.resolve(channel);
          },
          reject: refuse,
        }),
        refuse,
      );
    };
    session.on('exec', (_accept, reject, info) => {
      command(reject, (answer) => ({
        type: 'exec',
        command: info.command,
        ...answer,
      }));
    });
    session.on('shell', (_accept, reject) => {
      command(reject, (answer) => ({ type: 'shell', ...answer }));
    });
    // Answered here, so that their replies keep the order of the requests.
    for (const refused of ['x11', 'subsystem']) {
      session.on(
        refused,
        (_accept: unknown, reject: (() => void) | undefined) =>
          slot(reject)(false),
      );
    }
  }
}
