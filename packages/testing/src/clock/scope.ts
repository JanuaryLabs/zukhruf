import { AsyncLocalStorage, createHook } from 'node:async_hooks';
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
]);

/** The longest real time a disposal waits for the work of its scope to end. */
const DRAIN_MS = 100;

interface Operation {
  readonly kind: 'operation';
  readonly type: string;
  readonly started: number;
}

/** The scope of the IdleClock that the async context opened. */
const scopes = new AsyncLocalStorage<Scope>();

/** The async operations of a scope that are work, until their `destroy`. */
const operations = new Map<number, Scope>();

const hook = createHook({
  init(asyncId, type) {
    const scope = scopes.getStore();
    if (scope === undefined || !scope.open) return;
    if (WAITS.has(type)) {
      scope.changed();
      return;
    }
    operations.set(asyncId, scope);
    scope.hold(asyncId, { kind: 'operation', type, started: now() });
  },
  destroy(asyncId) {
    const scope = operations.get(asyncId);
    if (scope === undefined) return;
    operations.delete(asyncId);
    scope.release(asyncId);
  },
});

/** The open scopes of the process: the hook runs while there is one. */
const opened = new Set<Scope>();

/** The real clock, for how long work has been in flight. */
const real: Pick<Clock, 'performance'> = globalThis;

function now(): number {
  return real.performance.now();
}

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
  readonly #held = new Map<number, Operation>();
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

  hold(asyncId: number, work: Operation): void {
    this.#held.set(asyncId, work);
    this.changed();
  }

  release(asyncId: number): void {
    if (this.#held.delete(asyncId)) this.changed();
  }

  /** The work in flight, in the order it started. */
  busy(): PendingWork[] {
    const at = now();
    return [...this.#held.values()]
      .sort((a, b) => a.started - b.started)
      .map((held) => ({
        kind: 'operation',
        type: held.type,
        pendingMs: at - held.started,
      }));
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
    for (const asyncId of this.#held.keys()) operations.delete(asyncId);
    this.#held.clear();
  }
}
