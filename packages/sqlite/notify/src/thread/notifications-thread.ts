import { EventEmitter } from 'node:events';

import { type Clock, Future, delay, isAttachable } from '@zukhruf/async';
import { ConnectionLostError } from '@zukhruf/rpc';

import { DisposedError } from '../disposed-error.ts';
import { checkChannel, checkPayload } from '../limits.ts';
import type { Notification } from '../notifications.ts';
import { EngineThread, type ThreadHost } from './engine-thread.ts';
import type { EngineOptions, ThreadMethods } from './protocol.ts';

// pg-boss's reconnect of a lost LISTEN waits 1 s, doubling up to 30 s (db.js:159-178).
const backoff = (failures: number) => Math.min(2 ** failures, 30) * 1000;

const unattached: AsyncDisposable = { async [Symbol.asyncDispose]() {} };

/**
 * Where the thread is: none before the first call or after a first attempt
 * that failed, an attempt that waits its backoff on the clock, an attempt
 * that spawns one and opens the notifications on it in real time (the first,
 * or one that replaces a lost thread), the thread that runs, or a dispose,
 * which every later call finds.
 */
type Phase =
  | { kind: 'unstarted' }
  | { kind: 'backoff'; attempt: Future<EngineThread> }
  | { kind: 'opening'; attempt: Future<EngineThread> }
  | { kind: 'live'; thread: EngineThread }
  | { kind: 'disposed'; ended: Future<void> };

/**
 * Postgres's LISTEN and NOTIFY for one SQLite file, run by `Notifications`
 * in a worker thread. `node:sqlite` is synchronous, so the commits, fsyncs and
 * busy waits of the notifications block that thread and never the host's. A
 * thread that ends outside a dispose is started again and listens again, as
 * pg-boss's LISTEN reconnects (db.js:159-178).
 */
export class NotificationsThread
  extends EventEmitter<{
    notification: [Notification];
    error: [unknown];
    warning: [unknown];
  }>
  implements AsyncDisposable
{
  readonly #options: EngineOptions;
  readonly #clock: Clock;
  readonly #remote: boolean;
  /** The channels as the calls asked, at once: unlisten stops a channel before the thread hears it, and a new thread listens on each. */
  readonly #wanted = new Set<string>();
  readonly #ended = new AbortController();
  #failures = 0;
  #phase: Phase = { kind: 'unstarted' };
  #attachment = unattached;

  /**
   * Runs nothing (ADR 0016). The first `listen`, `unlisten` or `notify`
   * attaches a clock that has `attach`, as pg-boss's TestClock, which gets
   * the thread's idle() until the dispose, and spawns the thread, which opens
   * the file with `synchronous` FULL and builds a `SqliteDatabase` over it.
   * A failure rejects that call and leaves no thread; the next call tries
   * again.
   */
  constructor(options: {
    readonly path: string;
    readonly clock: Clock;
    /** Rows above the lowest listener position; default 1_048_576 (ADR 0005). */
    readonly maxQueuedNotifications?: number;
  }) {
    super();
    const { clock, ...engine } = options;
    this.#options = engine;
    this.#clock = clock;
    this.#remote = clock !== globalThis;
  }

  /** Resolves when the registration has committed; each notification that commits after it comes to `notification`. */
  async listen(channel: string): Promise<void> {
    checkChannel(channel);
    this.#assertOpen();
    const had = this.#wanted.has(channel);
    this.#wanted.add(channel);
    try {
      await this.#call('listen', [channel]);
    } catch (error) {
      if (!had) this.#wanted.delete(channel);
      throw error;
    }
  }

  /** Stops the notifications of the channel at once; the last one removes the listener's row and closes its socket. */
  async unlisten(channel: string): Promise<void> {
    checkChannel(channel);
    this.#assertOpen();
    this.#wanted.delete(channel);
    await this.#call('unlisten', [channel]);
  }

  /**
   * Inserts the notification in a BEGIN IMMEDIATE transaction of the thread's
   * connection, and resolves when it has committed. It cannot join a
   * transaction of the caller: no connection crosses a thread.
   */
  async notify(channel: string, payload = ''): Promise<void> {
    checkChannel(channel);
    checkPayload(payload);
    this.#assertOpen();
    await this.#call('notify', [channel, payload]);
  }

  /**
   * Disposes the notifications in the thread, as `Notifications` disposes,
   * and waits for the thread to exit. The clock lets go of the thread first,
   * so it never asks a thread that is closing.
   */
  async [Symbol.asyncDispose](): Promise<void> {
    let phase = this.#phase;
    if (phase.kind !== 'disposed') {
      const ending = phase;
      this.#wanted.clear();
      this.#ended.abort();
      phase = {
        kind: 'disposed',
        ended: Future.run(() => this.#dispose(ending)),
      };
      this.#phase = phase;
    }
    await phase.ended.wait();
  }

  async #dispose(phase: Exclude<Phase, { kind: 'disposed' }>) {
    if (phase.kind === 'unstarted') {
      await this.#attachment[Symbol.asyncDispose]();
      return;
    }
    if (phase.kind === 'live') {
      await this.#attachment[Symbol.asyncDispose]();
      await phase.thread.close();
      return;
    }
    // An attempt that sees the dispose closes its own thread. The first one
    // attaches the clock before it spawns, so the attachment is known once
    // it settled.
    const [attempt] = await Promise.allSettled([phase.attempt.wait()]);
    await this.#attachment[Symbol.asyncDispose]();
    if (attempt.status === 'fulfilled') await attempt.value.close();
  }

  /**
   * Sends the call in the caller's turn when the thread runs, so calls reach
   * it in the order they were made. The first call starts the first attempt.
   * A call made during an attempt waits for it, and gets its error when it
   * fails.
   */
  #call<M extends 'listen' | 'unlisten' | 'notify'>(
    method: M,
    params: Parameters<ThreadMethods[M]>,
  ): Promise<void> {
    if (this.#phase.kind === 'unstarted') this.#phase = this.#attempt(0, false);
    const phase = this.#phase;
    if (phase.kind === 'live') return phase.thread.call(method, params);
    if (phase.kind === 'disposed') return Promise.reject(new DisposedError());
    return phase.attempt.wait().then((thread) => thread.call(method, params));
  }

  #assertOpen(): void {
    if (this.#phase.kind === 'disposed') throw new DisposedError();
  }

  /**
   * What the clock waits for: an attempt that opens in real time, a call that
   * is out and the round trip of the thread that runs. A backoff is a timer
   * of the clock, which the clock must move: it is quiet.
   */
  async #idle(): Promise<boolean> {
    const phase = this.#phase;
    const opened = phase.kind === 'opening';
    if (opened) await Promise.allSettled([phase.attempt.wait()]);
    const now = this.#phase;
    if (now.kind !== 'live') return opened;
    try {
      return (await now.thread.idle()) || opened;
    } catch (error) {
      // A thread lost meanwhile has nothing in flight; its restart waits its backoff.
      if (error instanceof ConnectionLostError) return opened;
      throw error;
    }
  }

  /**
   * The first attempt attaches the clock in the turn of the first call, so
   * the clock waits for the thread too; its failure goes to the calls that
   * wait for it and leaves the next call to start again. Each failed restart
   * goes to `error`, and the next one waits longer.
   */
  #attempt(
    wait: number,
    restart: boolean,
  ): Extract<Phase, { kind: 'backoff' | 'opening' }> {
    const attaching = restart ? Promise.resolve() : this.#attach();
    const attempt: Future<EngineThread> = Future.run(async () => {
      await this.#backoff(wait);
      // The attempt leaves its backoff for the real time of its thread.
      if (this.#phase.kind === 'backoff' && this.#phase.attempt === attempt)
        this.#phase = { kind: 'opening', attempt };
      await attaching;
      return this.#launch(restart);
    });
    void attempt.wait().then(
      (thread) => {
        this.#failures = 0;
        if (this.#phase.kind === 'backoff' || this.#phase.kind === 'opening')
          this.#phase = { kind: 'live', thread };
      },
      (error: unknown) => {
        if (this.#ended.signal.aborted) return;
        if (!restart) {
          if (this.#phase.kind === 'opening' && this.#phase.attempt === attempt)
            this.#phase = { kind: 'unstarted' };
          return;
        }
        this.#failures++;
        this.#phase = this.#attempt(backoff(this.#failures), true);
        this.#report('error', error);
      },
    );
    return { kind: wait > 0 ? 'backoff' : 'opening', attempt };
  }

  /** Gives a clock that has `attach` the thread's idle(), once, until the dispose. */
  async #attach(): Promise<void> {
    const clock = this.#clock;
    if (
      !this.#remote ||
      !isAttachable(clock) ||
      this.#attachment !== unattached
    )
      return;
    this.#attachment = await clock.attach({ idle: () => this.#idle() });
  }

  /** Waits `wait` ms on the clock, or until the dispose. */
  async #backoff(wait: number): Promise<void> {
    if (wait === 0) return;
    const ended = this.#ended.signal;
    await delay(wait, { clock: this.#clock, signal: ended }).catch(
      (error: unknown) => {
        if (!ended.aborted) throw error;
      },
    );
  }

  /**
   * Spawns a thread and opens the notifications on it. A restart listens
   * again on each channel that the calls want; the calls that wait for the
   * first attempt listen themselves. A thread whose attempt failed or that
   * the dispose overtook does not stay.
   */
  async #launch(restart: boolean): Promise<EngineThread> {
    const ended = this.#ended.signal;
    if (ended.aborted) throw new DisposedError();
    const thread = new EngineThread(this.#threadHost());
    try {
      await thread.call('open', [
        this.#options,
        this.#remote ? 'remote' : 'local',
      ]);
      if (restart)
        for (const channel of this.#wanted) {
          await thread.call('listen', [channel]);
        }
    } catch (error) {
      await thread.terminate();
      // A thread that crashed loses each call with ConnectionLostError: its
      // own error tells why.
      const exit = await thread.exited();
      throw exit.kind === 'crashed' ? exit.error : error;
    }
    if (this.#ended.signal.aborted) {
      await thread.close();
      throw new DisposedError();
    }
    return thread;
  }

  /** Emits a notification as `Notifications` delivers it: a listener's throw goes to `error`. */
  #deliver(notification: Notification) {
    if (!this.#wanted.has(notification.channel)) return;
    try {
      this.emit('notification', notification);
    } catch (error) {
      this.#report('error', error);
    }
  }

  /**
   * An `error` that nobody hears, or what a listener of the event throws,
   * ends the host as it ends the main thread's process; the link's server
   * would make it a process warning.
   */
  #report(event: 'error' | 'warning', error: unknown) {
    try {
      this.emit(event, error);
    } catch (thrown) {
      process.nextTick(() => {
        throw thrown;
      });
    }
  }

  #threadHost(): ThreadHost {
    return {
      clock: this.#clock,
      remote: this.#remote,
      notification: (notification) => this.#deliver(notification),
      error: (error) => this.#report('error', error),
      warning: (warning) => this.#report('warning', warning),
      // A crash during an attempt fails the attempt, which reports it once.
      crashed: (thread, error) => {
        const phase = this.#phase;
        if (phase.kind === 'live' && phase.thread === thread)
          this.#report('error', error);
      },
      lost: (thread) => {
        const phase = this.#phase;
        if (phase.kind !== 'live' || phase.thread !== thread) return;
        this.#phase = this.#attempt(backoff(this.#failures), true);
      },
    };
  }
}
