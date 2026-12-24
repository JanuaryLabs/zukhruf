import { extname } from 'node:path';
import { Worker } from 'node:worker_threads';

import { type Clock, Cond, Latch } from '@zukhruf/async';
import {
  type CalledMethod,
  Client,
  ConnectionLostError,
  ConnectionSupervisor,
  type NotifiedMethod,
  type RpcMessage,
  Server,
  WorkerConnection,
} from '@zukhruf/rpc';

import type { Notification } from '../notifications.ts';
import {
  type HostMethods,
  type ThreadMethods,
  errors,
  hostParams,
  tag,
  threadAnswers,
} from './protocol.ts';

// The thread's module beside this one: `.ts` when Node runs the source, `.js`
// when it runs the build.
const entry = new URL(
  `./notify-thread${extname(import.meta.filename)}`,
  import.meta.url,
);

/** How a thread ended: by itself or by the host, or by an error that nothing in it caught. */
export type Exit =
  | { readonly kind: 'ended' }
  | { readonly kind: 'crashed'; readonly error: unknown };

/** What one thread reports to the notifications that started it. */
export interface ThreadHost {
  readonly clock: Clock;
  /** Whether the thread's timers and time come from `clock`. */
  readonly remote: boolean;
  notification(notification: Notification): void;
  error(error: unknown): void;
  warning(warning: unknown): void;
  /** The thread threw an error that nothing in it caught, and ends. */
  crashed(thread: EngineThread, error: unknown): void;
  /** The thread ended without being asked to. */
  lost(thread: EngineThread): void;
}

/**
 * One worker thread of the notifications, from its spawn to its exit, and
 * the host's end of its link: a `Client` for the thread's methods, and a
 * `Server` of the notifications, the errors, the warnings and the timers. A
 * link carries one thread only, so a call in flight on a lost thread never goes
 * out again.
 */
export class EngineThread {
  readonly #worker: Worker;
  readonly #link: ConnectionSupervisor<RpcMessage>;
  readonly #client: Client<ThreadMethods>;
  readonly #host: ThreadHost;
  /** The timers the thread armed on the host's clock, by the thread's id. */
  readonly #timers = new Map<number, unknown>();
  readonly #exited = new Latch<Exit>();
  /** How many calls sent to the thread have not answered. */
  #out = 0;
  /** Broadcasts each answer, so that `idle` waits while calls are out. */
  readonly #answered = new Cond();
  /** What reached the host from the thread, counted: the answers, the notifications, the errors and the warnings. */
  #arrivals = 0;
  #arrivalsAtIdle = 0;
  /** Whether the host still talks to the thread, or let it go. */
  #phase: { kind: 'serving' } | { kind: 'ending' } = { kind: 'serving' };

  constructor(host: ThreadHost) {
    this.#host = host;
    this.#worker = new Worker(entry);
    this.#link = new ConnectionSupervisor(
      new WorkerConnection<RpcMessage>(this.#worker, { tag }),
    );
    this.#client = new Client<ThreadMethods>(this.#link, {
      errors,
      answers: threadAnswers,
    });
    new Server(this.#served(), { methods: hostParams, errors }).serve(
      this.#link,
    );
    // Node emits the thread's uncaught error before its 'exit', and
    // events.once would reject on it.
    let exit: Exit = { kind: 'ended' };
    this.#worker.on('error', (error) => {
      exit = { kind: 'crashed', error };
      if (this.#phase.kind === 'serving') host.crashed(this, error);
    });
    this.#worker.once('exit', () => {
      this.#clearTimers();
      this.#exited.open(exit);
      if (this.#phase.kind === 'serving') host.lost(this);
    });
  }

  /** How the thread ended, once it has. */
  exited(): Promise<Exit> {
    return this.#exited.wait();
  }

  call<M extends CalledMethod<ThreadMethods>>(
    method: M,
    params: Parameters<ThreadMethods[M]>,
  ): Promise<Awaited<ReturnType<ThreadMethods[M]>>> {
    this.#stamp();
    const answer = this.#client.call(method, params);
    this.#out++;
    const answered = () => {
      this.#out--;
      this.#arrivals++;
      this.#answered.broadcast();
    };
    answer.then(answered, answered);
    return answer;
  }

  /**
   * pg-boss's idle (activity.js:78-94): resolves once no call is out and the
   * thread has answered a round trip, `true` if it had to wait or something
   * reached the host since the last idle(). That `true` makes the clock ask
   * every target again (clock.js:191-192): a notification that came may have
   * made the host call another thread, whose idle() already said quiet.
   */
  async idle(): Promise<boolean> {
    let waited = false;
    while (this.#out > 0) {
      waited = true;
      await this.#answered.wait({ signal: undefined });
    }
    await this.#client.call('idle', []);
    const arrived = this.#arrivals !== this.#arrivalsAtIdle;
    this.#arrivalsAtIdle = this.#arrivals;
    return waited || arrived;
  }

  /** Disposes the thread's notifications, lets the thread exit, and waits until it has. */
  async close() {
    try {
      await this.call('dispose', []);
    } catch (error) {
      // A thread that was lost has nothing left to dispose.
      if (!(error instanceof ConnectionLostError)) throw error;
    } finally {
      await this.end();
    }
  }

  /** Stops the thread at once: an attempt that failed. */
  async terminate() {
    if (this.#phase.kind === 'serving') {
      this.#phase = { kind: 'ending' };
      await this.#worker.terminate();
      await this.#link.close();
    }
    await this.#exited.wait();
  }

  async end() {
    if (this.#phase.kind === 'serving') {
      this.#phase = { kind: 'ending' };
      try {
        this.#client.notify('end', []);
      } catch (error) {
        // A thread that the link no longer reaches cannot hear the word.
        if (!(error instanceof ConnectionLostError)) throw error;
        await this.#worker.terminate();
      }
      // The link's own close leaves a call that is out waiting forever; the
      // client's dispose closes the link and rejects it with ConnectionLostError.
      await this.#client[Symbol.asyncDispose]();
    }
    await this.#exited.wait();
  }

  /** Nothing goes to a thread that is ending: a timer may still fire meanwhile. */
  #notify<M extends NotifiedMethod<ThreadMethods>>(
    method: M,
    params: Parameters<ThreadMethods[M]>,
  ) {
    if (this.#phase.kind === 'ending') return;
    this.#stamp();
    this.#client.notify(method, params);
  }

  #stamp() {
    if (this.#host.remote && this.#phase.kind === 'serving') {
      this.#client.notify('time', [this.#host.clock.performance.now()]);
    }
  }

  #clearTimers() {
    for (const timer of this.#timers.keys()) this.#disarm(timer);
  }

  #disarm(timer: number) {
    if (!this.#timers.has(timer)) return;
    this.#host.clock.clearTimeout(this.#timers.get(timer));
    this.#timers.delete(timer);
  }

  #served(): HostMethods {
    const host = this.#host;
    return {
      notification: (notification) => {
        this.#arrivals++;
        host.notification(notification);
      },
      error: (error) => {
        this.#arrivals++;
        host.error(errors.decode(error));
      },
      warning: (warning) => {
        this.#arrivals++;
        host.warning(errors.decode(warning));
      },
      arm: (timer, ms) => {
        this.#timers.set(
          timer,
          host.clock.setTimeout(() => {
            this.#timers.delete(timer);
            this.#notify('fire', [timer]);
          }, ms),
        );
      },
      disarm: (timer) => this.#disarm(timer),
    };
  }
}
