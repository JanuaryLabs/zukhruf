import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

import {
  type AttachableClock,
  Future,
  type WallClock,
  isAttachable,
} from '@zukhruf/async';
import { PresenceGroup, assertLocalDirectory } from '@zukhruf/fs';
import { NotificationsThread } from '@zukhruf/sqlite-notify/thread';
import type { SqliteJobQueueOptions } from '@zukhruf/sqlite-queue';
import { SqliteJobQueueThread } from '@zukhruf/sqlite-queue/thread';

import { DeprecatedRevisionError, DisposedError } from './errors.ts';
import { PoolWarning } from './pool-warning.ts';
import { type WorkerKind, revisionsPrefix } from './worker-kind.ts';

// The least heartbeat that pg-boss accepts (attorney.js:578). A job of a dead
// owner goes back to the store about 11 s after its last touch (ADR 0017).
const HEARTBEAT_SECONDS = 10;

// The queues that one read of the store's list gives.
const QUEUES_PAGE = 100;

/** The owner touches each running job at half its heartbeat, as pg-boss's work does (manager.js:538). */
export const TOUCH_INTERVAL = (HEARTBEAT_SECONDS * 1_000) / 2;

type BossClock = NonNullable<SqliteJobQueueOptions['clock']>;

/**
 * The SQLite file of the store of one computer, and its folder, where the
 * election keeps its claim files (ADR 0015). Only this form of the store is
 * built: a `postgres://` address throws at once (ADR 0025), so `new Pool` and
 * `new PoolWorkers` refuse it before any thread starts.
 */
export class StoreFile {
  readonly path: string;
  readonly folder: string;

  constructor(address: string) {
    if (/^postgres(?:ql)?:\/\//.test(address))
      throw new TypeError(
        'A postgres:// store is not built yet: the store of one computer is the path of a SQLite file (ADR 0025).',
      );
    this.path = address;
    this.folder = dirname(address);
  }
}

/**
 * Where the store is: unopened before its first start and after a start that
 * failed, an open that the starts wait for, open, or a disposal, which every
 * later start finds.
 */
type Phase =
  | { kind: 'unopened' }
  | { kind: 'opening'; attempt: Future<void> }
  | { kind: 'open' }
  | { kind: 'disposed'; ended: Future<void> };

/**
 * The store of one computer, as one host of a kind uses it: its job queue and
 * its notifications, each in a worker thread of its own with its own
 * connection to the SQLite file, so the commits, fsyncs and busy waits of the
 * file never block the host (ADR 0028). Each pass of the queue's supervisor
 * runs every second, and its monitor in each pass, so a job whose heartbeat
 * ended goes back about a second later (ADR 0017).
 */
export class Store<Input, Output> implements AsyncDisposable {
  /**
   * The callers that run, in the folder `<store>.callers`. The name of each is
   * the last part of the address of its pipe, which each of its jobs carries.
   */
  readonly callers: PresenceGroup;
  /** The queue, which answers its calls once `start` resolved. */
  readonly queue: SqliteJobQueueThread;
  readonly #notifications: NotificationsThread;
  readonly #folder: string;
  readonly #kind: WorkerKind<Input, Output>;
  readonly #channel: string;
  #phase: Phase = { kind: 'unopened' };

  /**
   * Runs nothing: it builds the thread forms of the queue and of the
   * notifications, which spawn no thread until their first call. The first
   * `start` opens the store for the kind, and listens on `channel`.
   */
  constructor(
    file: StoreFile,
    clock: WallClock,
    kind: WorkerKind<Input, Output>,
    channel: string,
  ) {
    this.callers = new PresenceGroup(`${file.path}.callers`);
    this.#folder = file.folder;
    this.#kind = kind;
    this.#channel = channel;
    this.queue = new SqliteJobQueueThread({
      path: file.path,
      // With no clock, pg-boss's own when the pool's is globalThis: the
      // thread then keeps its timers itself, and asks the host for none.
      ...(clock !== globalThis && { clock: bossClock(clock) }),
      superviseIntervalSeconds: 1,
      monitorIntervalSeconds: 1,
      schedule: false,
    });
    this.#notifications = new NotificationsThread({ path: file.path, clock });
  }

  /** The events of the notifications. The store listens on its channel at `start`. */
  get notifications(): Pick<NotificationsThread, 'on'> {
    return this.#notifications;
  }

  /**
   * Opens the store, once. It first rejects with `NetworkDirectoryError` when
   * the folder is on a network file system, before the folder or the file
   * exists (#6197): the locks of the SQLite file and of the election's claim
   * files do not hold there. Then it makes the folder, starts the queue,
   * whose first call makes or updates its tables, creates the queue of the
   * kind's revision with the kind's rules, and listens on the channel, whose
   * first call makes the tables of the notifications. Starts made together
   * wait for one open. An open that fails rejects each of them, and the next
   * start opens again.
   */
  start(): Promise<void> {
    const phase = this.#phase;
    if (phase.kind === 'open') return Promise.resolve();
    if (phase.kind === 'opening') return phase.attempt.wait();
    if (phase.kind === 'disposed') return Promise.reject(new DisposedError());
    const opening: Extract<Phase, { kind: 'opening' }> = {
      kind: 'opening',
      attempt: Future.run(() => this.#open()),
    };
    this.#phase = opening;
    // Settles the phase before any start that waits resumes, so a start
    // that follows a failed one opens again.
    void opening.attempt.wait().then(
      () => {
        if (this.#phase === opening) this.#phase = { kind: 'open' };
      },
      () => {
        if (this.#phase === opening) this.#phase = { kind: 'unopened' };
      },
    );
    return opening.attempt.wait();
  }

  async #open(): Promise<void> {
    await assertLocalDirectory(this.#folder);
    await mkdir(this.#folder, { recursive: true });
    await this.queue.start();
    await this.queue.createQueue(this.#kind.queue, {
      policy: this.#kind.policy,
      retryLimit: this.#kind.retryLimit,
      expireInSeconds: this.#kind.expireInSeconds,
      heartbeatSeconds: HEARTBEAT_SECONDS,
    });
    await this.#notifications.listen(this.#channel);
  }

  /**
   * The error of a deprecated revision when the store holds the queue of a
   * newer revision of the kind, which a host of that revision created at its
   * start (ADR 0022). The queues of the kind sort together, after the prefix.
   */
  async deprecation(): Promise<DeprecatedRevisionError | undefined> {
    const kind = this.#kind;
    const prefix = revisionsPrefix(kind.name);
    let newest = kind.revision;
    let after = prefix;
    for (;;) {
      const page = await this.queue.getQueues(undefined, {
        after,
        limit: QUEUES_PAGE,
      });
      const ofKind = page.filter(({ name }) => name.startsWith(prefix));
      for (const { name } of ofKind) {
        const digits = name.slice(prefix.length);
        if (/^\d+$/.test(digits)) newest = Math.max(newest, Number(digits));
      }
      const last = page.at(-1);
      if (last === undefined || ofKind.length < QUEUES_PAGE) break;
      after = last.name;
    }
    return newest > kind.revision
      ? new DeprecatedRevisionError({
          kind: kind.name,
          revision: kind.revision,
          newest,
        })
      : undefined;
  }

  /**
   * Tells the hosts on the store of news, after its write committed. A wake
   * only says "read the store", so a notify that fails is a lost wake, which
   * the backstop finds (ADR 0018): a warning, not a failure of the caller.
   */
  tell(channel: string, payload: string): void {
    this.#notifications.notify(channel, payload).catch((error: unknown) =>
      process.emitWarning(
        new PoolWarning(error, {
          code: 'ZUKHRUF_POOL_NOTIFY_FAILED',
          channel,
        }),
      ),
    );
  }

  /** Ends both threads, after the open in flight, if one is. */
  async [Symbol.asyncDispose](): Promise<void> {
    let phase = this.#phase;
    if (phase.kind !== 'disposed') {
      const ending = phase;
      phase = {
        kind: 'disposed',
        ended: Future.run(() => this.#close(ending)),
      };
      this.#phase = phase;
    }
    await phase.ended.wait();
  }

  async #close(phase: Exclude<Phase, { kind: 'disposed' }>): Promise<void> {
    if (phase.kind === 'opening')
      await Promise.allSettled([phase.attempt.wait()]);
    try {
      await this.#notifications[Symbol.asyncDispose]();
    } finally {
      await this.queue.stop();
    }
  }
}

/**
 * pg-boss's clock, which the queue takes, on the clock of the pool. A clock
 * that has pg-boss's `attach` keeps it, so the queue's thread attaches its
 * idle() as the notifications' thread does.
 */
function bossClock(clock: WallClock): BossClock {
  const boss: BossClock = {
    now: () => clock.Date.now(),
    setTimeout: (callback, ms) => clock.setTimeout(callback, ms),
    clearTimeout: (timer) => clock.clearTimeout(timer),
    setInterval: (callback, ms) => new Interval(clock, callback, ms),
    clearInterval: (interval) => {
      if (interval instanceof Interval) interval.clear();
    },
  };
  if (!isAttachable(clock)) return boss;
  const attach: AttachableClock['attach'] = (target) => clock.attach(target);
  return Object.assign(boss, { attach });
}

/** A repeating timer made of one timer at a time on the clock. */
class Interval {
  readonly #clock: WallClock;
  #timer: unknown;

  constructor(clock: WallClock, callback: () => void, ms: number) {
    this.#clock = clock;
    const tick = () => {
      this.#timer = clock.setTimeout(tick, ms);
      callback();
    };
    this.#timer = clock.setTimeout(tick, ms);
  }

  clear(): void {
    this.#clock.clearTimeout(this.#timer);
  }
}
