import { AsyncLocalStorage, createHook } from 'node:async_hooks';
import { subscribe } from 'node:diagnostics_channel';
import { ClientRequest } from 'node:http';
import { Socket } from 'node:net';
import { setImmediate } from 'node:timers/promises';

import type { Clock } from '@zukhruf/async';

import type { PendingWork } from './pending-work.ts';

/** The async_hooks type of a timer of an IdleClock: a wait, as a real `Timeout` is. */
export const TIMER = 'IdleClockTimer';

/**
 * The async_hooks types that exist whether or not work is pending: a socket,
 * a server, a file handle or a real timer waits, and a promise is awaited.
 * Every other type is work until its `destroy`, as Go's synctest counts every
 * state that is not on its list of durable waits as running (ADR 0055).
 * `Immediate` and `TickObject` are work: the clock's own turn runs outside
 * every scope, so they never make a loop.
 */
const WAITS = new Set([
  'TCPWRAP',
  'TCPSERVERWRAP',
  'PIPEWRAP',
  'PIPESERVERWRAP',
  'TLSWRAP',
  'JSSTREAM',
  'Timeout',
  TIMER,
  'PROMISE',
  'Microtask',
  'HTTPINCOMINGMESSAGE',
  'HTTPCLIENTREQUEST',
  'FILEHANDLE',
  'ZLIB',
  'MESSAGEPORT',
  'WORKER',
  'PROCESSWRAP',
  'STREAM_END_OF_STREAM',
  'DNSCHANNEL',
  'HTTP2SESSION',
  'PendingRequest',
  'HTTP2STREAM',
  'HTTP2SETTINGS',
  'HTTP2PING',
  // The handlers of undici's own API live until garbage collection; the
  // request channels hold their requests.
  'UNDICI_REQUEST',
  'UNDICI_STREAM',
  'UNDICI_PIPELINE',
  'UNDICI_CONNECT',
  'UNDICI_UPGRADE',
  'UNDICI_POOL_QUEUED_REQUEST',
]);

/** The longest real time a disposal waits for the work of its scope to end. */
const DRAIN_MS = 100;

interface Request {
  readonly kind: 'request';
  readonly method: string;
  readonly url: string;
  readonly started: number;
}

interface Operation {
  readonly kind: 'operation';
  readonly type: string;
  readonly started: number;
}

/** The scope of the IdleClock that the async context opened. */
const scopes = new AsyncLocalStorage<Scope>();

/** The async operations of a scope that are work, until their `destroy`. */
const operations = new Map<number, Scope>();

/** The operations of `operations` whose type is in `ONCE`, until their `after`. */
const once = new Set<number>();

/**
 * The sockets that carry an HTTP request: the request channels see their
 * work, so the reply rule leaves them alone (ADR 0055 rule 7).
 */
const httpSockets = new WeakSet<Socket>();

/** The scope of each undici request, until its trailers or its error. */
const undiciRequests = new WeakMap<object, Scope>();

/** The scope of each HTTP/2 stream, until its close. */
const http2Streams = new WeakMap<object, Scope>();

/**
 * The types whose callback runs once: their work ends when the callback
 * returns, at its `after`. Their `destroy` comes only at the next event-loop
 * wake: an `Immediate` that ran in the same turn as the clock's check stayed
 * pending until a real timer or a socket woke the loop (a 200 ms h2c response).
 */
const ONCE = new Set(['Immediate', 'TickObject']);

/** Ends the operation `asyncId` of a scope, once. */
function end(asyncId: number): void {
  const scope = operations.get(asyncId);
  if (scope === undefined) return;
  operations.delete(asyncId);
  scope.release(asyncId);
}

const hook = createHook({
  init(asyncId, type) {
    const scope = scopes.getStore();
    if (scope === undefined || !scope.open) return;
    if (WAITS.has(type)) {
      scope.changed();
      return;
    }
    operations.set(asyncId, scope);
    if (ONCE.has(type)) once.add(asyncId);
    scope.hold(asyncId, { kind: 'operation', type, started: now() });
  },
  after(asyncId) {
    if (once.delete(asyncId)) end(asyncId);
  },
  destroy(asyncId) {
    once.delete(asyncId);
    end(asyncId);
  },
});

/** The open scopes of the process: the hook runs while there is one. */
const opened = new Set<Scope>();

/** The real clock, for how long work has been in flight. */
const real: Pick<Clock, 'performance'> = globalThis;

function now(): number {
  return real.performance.now();
}

/**
 * A property of a channel message or of what it carries. No `in` check: the
 * socket proxy of an HTTP/2 session answers `in` with false for the socket's
 * own properties, such as `localPort`, though it gives their values.
 */
function property(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null
    ? Reflect.get(value, key)
    : undefined;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** The open scope of the caller's async context: Node.js publishes each channel below in the context of the code that started the work. */
function current(): Scope | undefined {
  const scope = scopes.getStore();
  return scope?.open === true ? scope : undefined;
}

subscribe('http.client.request.start', (message) => {
  const scope = current();
  const request = property(message, 'request');
  if (scope === undefined || !(request instanceof ClientRequest)) return;
  request.once('socket', (socket) => {
    httpSockets.add(socket);
  });
  scope.hold(request, {
    kind: 'request',
    method: request.method,
    url: `${request.protocol}//${request.host}${request.path}`,
    started: now(),
  });
  // Not `http.client.response.finish`: it fires at the headers, before the body.
  request.once('close', () => {
    scope.release(request);
  });
});

subscribe('undici:request:create', (message) => {
  const scope = current();
  const request = property(message, 'request');
  if (scope === undefined || typeof request !== 'object' || request === null) {
    return;
  }
  undiciRequests.set(request, scope);
  scope.hold(request, {
    kind: 'request',
    method: text(property(request, 'method')),
    url: `${text(property(request, 'origin'))}${text(property(request, 'path'))}`,
    started: now(),
  });
});

subscribe('undici:client:sendHeaders', (message) => {
  const socket = property(message, 'socket');
  if (socket instanceof Socket) httpSockets.add(socket);
});

for (const name of ['undici:request:trailers', 'undici:request:error']) {
  subscribe(name, (message) => {
    const request = property(message, 'request');
    if (typeof request !== 'object' || request === null) return;
    undiciRequests.get(request)?.release(request);
    undiciRequests.delete(request);
  });
}

subscribe('http2.client.stream.start', (message) => {
  const scope = current();
  const stream = property(message, 'stream');
  const headers = property(message, 'headers');
  if (scope === undefined || typeof stream !== 'object' || stream === null) {
    return;
  }
  http2Streams.set(stream, scope);
  // The session's socket is a proxy of the socket that the client connected.
  scope.http2(property(property(stream, 'session'), 'socket'));
  scope.hold(stream, {
    kind: 'request',
    method: text(property(headers, ':method')),
    url: `${text(property(headers, ':scheme'))}://${text(property(headers, ':authority'))}${text(property(headers, ':path'))}`,
    started: now(),
  });
});

subscribe('http2.client.stream.close', (message) => {
  const stream = property(message, 'stream');
  if (typeof stream !== 'object' || stream === null) return;
  http2Streams.get(stream)?.release(stream);
  http2Streams.delete(stream);
});

subscribe('net.client.socket', (message) => {
  const scope = current();
  const socket = property(message, 'socket');
  if (scope === undefined || !(socket instanceof Socket)) return;
  scope.connected(socket);
});

/** Runs `callback` outside every scope, so the work it starts belongs to no test. */
export function outside<T>(callback: () => T): T {
  return scopes.exit(callback);
}

/**
 * The work that one test's async context started from the creation of its
 * IdleClock on, as a synctest bubble holds the goroutines that its test
 * started. It is the store of an AsyncLocalStorage, entered as
 * `Msw.intercept()` enters its own, so tests that run at the same time each
 * see only their own work.
 */
export class Scope {
  /** Each change of the scope: work that started or ended, or code that ran in it. */
  changes = 0;
  readonly #held = new Map<object | number, Request | Operation>();
  /** The client sockets that the scope connected, until their close. */
  readonly #sockets = new Set<Socket>();
  readonly #onChange: () => void;
  /** Aborts when the scope closes: from then on, new work of the context is not tracked. */
  readonly #closed = new AbortController();

  /** Opens the scope in the caller's async context. Throws when the context already has an open one. */
  constructor(onChange: () => void) {
    if (scopes.getStore()?.open === true) {
      throw new Error(
        'The async context already has an open IdleClock: a test has one clock, and a clock in a clock is not supported.',
      );
    }
    this.#onChange = onChange;
    if (opened.size === 0) hook.enable();
    opened.add(this);
    scopes.enterWith(this);
  }

  /** Whether new work of the context is tracked. */
  get open(): boolean {
    return !this.#closed.signal.aborted;
  }

  /**
   * Counts a change and tells the clock, outside the scope: a change comes
   * from inside an async_hooks callback in the scope's context, so a promise
   * that telling made there would be another change, and so on. Build 2 told
   * in the scope: 1,170,623 promise inits in one 0.5 s test (ADR 0055).
   */
  changed(): void {
    this.changes++;
    scopes.exit(this.#onChange);
  }

  hold(key: object | number, work: Request | Operation): void {
    this.#held.set(key, work);
    this.changed();
  }

  release(key: object | number): void {
    if (this.#held.delete(key)) this.changed();
  }

  connected(socket: Socket): void {
    this.#sockets.add(socket);
    socket.once('close', () => {
      this.#sockets.delete(socket);
    });
  }

  /** Marks the socket of an HTTP/2 session, which the scope connected, as HTTP: its streams are requests. */
  http2(proxy: unknown): void {
    const local = property(proxy, 'localPort');
    const remote = property(proxy, 'remotePort');
    for (const socket of this.#sockets) {
      if (socket.localPort === local && socket.remotePort === remote) {
        httpSockets.add(socket);
      }
    }
  }

  /** The work in flight, in the order it started. */
  busy(): PendingWork[] {
    const at = now();
    return [...this.#held.values()]
      .sort((a, b) => a.started - b.started)
      .map((held) =>
        held.kind === 'request'
          ? {
              kind: 'request',
              method: held.method,
              url: held.url,
              pendingMs: at - held.started,
            }
          : {
              kind: 'operation',
              type: held.type,
              pendingMs: at - held.started,
            },
      );
  }

  /**
   * Stops tracking new work, and returns the work that is still in flight
   * after the scope's work had two turns, and up to 100 ms of real time, to
   * end: an operation's `destroy` comes a turn or more after the code that
   * ended it.
   */
  async close(): Promise<PendingWork[]> {
    if (!opened.has(this)) return [];
    this.#closed.abort();
    const until = now() + DRAIN_MS;
    // A destroy comes a turn after its work ended, so the work gets two turns
    // even when a slow turn of a loaded process used up the time.
    for (
      let turn = 0;
      this.#held.size > 0 && (turn < 2 || now() < until);
      turn++
    ) {
      await setImmediate();
    }
    const pending = this.busy();
    this.abandon();
    return pending;
  }

  /** Stops tracking at once and forgets the scope's work. */
  abandon(): void {
    this.#closed.abort();
    if (!opened.delete(this)) return;
    if (opened.size === 0) hook.disable();
    for (const key of this.#held.keys()) {
      if (typeof key !== 'number') continue;
      operations.delete(key);
      once.delete(key);
    }
    this.#held.clear();
    this.#sockets.clear();
  }
}
