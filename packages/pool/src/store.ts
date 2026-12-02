import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

import type { WallClock } from '@zukhruf/async';
import { assertLocalDirectory } from '@zukhruf/fs';
import {
  type AttachableClock,
  NotificationsThread,
  isAttachable,
} from '@zukhruf/sqlite-notify/thread';
import { open } from '@zukhruf/sqlite-open';
import {
  SqliteJobQueue,
  type SqliteJobQueueOptions,
} from '@zukhruf/sqlite-queue';
import { SqliteJobQueueThread } from '@zukhruf/sqlite-queue/thread';

import { DeprecatedRevisionError } from './errors.ts';
import { PoolWarning } from './pool-warning.ts';
import { type WorkerKind, revisionOf, revisionsPrefix } from './worker-kind.ts';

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
 * The store of one computer: its job queue and its notifications, each in a
 * worker thread of its own with its own connection to the SQLite file, so
 * the commits, fsyncs and busy waits of the file never block the host (ADR
 * 0028). Each pass of the queue's supervisor runs every second, and its
 * monitor in each pass, so a job whose heartbeat ended goes back about a
 * second later (ADR 0017).
 */
export class Store implements AsyncDisposable {
  /** The path of the SQLite file of the store. */
  readonly path: string;
  readonly queue: SqliteJobQueueThread;
  readonly notifications: NotificationsThread;

  private constructor(
    file: StoreFile,
    queue: SqliteJobQueueThread,
    notifications: NotificationsThread,
  ) {
    this.path = file.path;
    this.queue = queue;
    this.notifications = notifications;
  }

  /**
   * Opens the store on the file. It first rejects with `NetworkDirectoryError`
   * when the folder is on a network file system, before the folder or the
   * file exists (#6197): the locks of the SQLite file and of the election's
   * claim files do not hold there, and no retry changes that. It installs
   * the tables of the queue and of the notifications, which keep the rows of
   * an earlier release. The queue's thread starts with `start`; the thread of
   * the notifications starts here.
   */
  static async open(file: StoreFile, clock: WallClock): Promise<Store> {
    await assertLocalDirectory(file.folder);
    await mkdir(file.folder, { recursive: true });
    {
      using database = open(file.path);
      SqliteJobQueue.install(database, { rows: 'keep' });
    }
    const queue = new SqliteJobQueueThread({
      path: file.path,
      // With no clock, pg-boss's own when the pool's is globalThis: the
      // thread then keeps its timers itself, and asks the host for none.
      ...(clock !== globalThis && { clock: bossClock(clock) }),
      superviseIntervalSeconds: 1,
      monitorIntervalSeconds: 1,
      schedule: false,
    });
    const notifications = await NotificationsThread.create({
      path: file.path,
      clock,
    });
    return new Store(file, queue, notifications);
  }

  /** Starts the queue, and creates the queue of the kind's revision with the kind's rules. */
  async start<Input, Output>(kind: WorkerKind<Input, Output>): Promise<void> {
    await this.queue.start();
    await this.queue.createQueue(kind.queue, {
      policy: kind.policy,
      retryLimit: kind.retryLimit,
      expireInSeconds: kind.expireInSeconds,
      heartbeatSeconds: HEARTBEAT_SECONDS,
    });
  }

  /**
   * The error of a deprecated revision when the store holds the queue of a
   * newer revision of the kind, which a host of that revision created at its
   * start (ADR 0022). The queues of the kind sort together, after the prefix.
   */
  async deprecation<Input, Output>(
    kind: WorkerKind<Input, Output>,
  ): Promise<DeprecatedRevisionError | undefined> {
    const prefix = revisionsPrefix(kind.name);
    let newest = kind.revision;
    let after = prefix;
    for (;;) {
      const page = await this.queue.getQueues(undefined, {
        after,
        limit: QUEUES_PAGE,
      });
      const ofKind = page.filter(({ name }) => name.startsWith(prefix));
      for (const { name } of ofKind)
        newest = Math.max(newest, revisionOf(kind.name, name) ?? newest);
      if (ofKind.length < QUEUES_PAGE) break;
      after = page.at(-1)!.name;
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
    this.notifications.notify(channel, payload).catch((error: unknown) =>
      process.emitWarning(
        new PoolWarning(error, {
          code: 'ZUKHRUF_POOL_NOTIFY_FAILED',
          channel,
        }),
      ),
    );
  }

  /** Ends both threads. */
  async [Symbol.asyncDispose](): Promise<void> {
    try {
      await this.notifications[Symbol.asyncDispose]();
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
