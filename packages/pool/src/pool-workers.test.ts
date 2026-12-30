import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import fsPromises, { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

import { createClock } from '@sinonjs/fake-timers';
import { describe, test } from '@testrig/parameterized';

import {
  type AttachableClock,
  Latch,
  WaitGroup,
  type WallClock,
  delay,
  untilAborted,
} from '@zukhruf/async';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { report } from '@zukhruf/errors';
import { TemporaryFiles } from '@zukhruf/fs';
import { NoServerError, PipeAddress } from '@zukhruf/pipes';
import { Command, Coprocess, type Process } from '@zukhruf/process';
import { NotificationsThread } from '@zukhruf/sqlite-notify/thread';
import { WriteAheadLog, open } from '@zukhruf/sqlite-open';
import {
  SqliteJobQueue,
  type SqliteJobQueueOptions,
} from '@zukhruf/sqlite-queue';
import { SqliteJobQueueThread } from '@zukhruf/sqlite-queue/thread';
import { waitFor } from '@zukhruf/testing/async';
import { TestClock } from '@zukhruf/testing/clock';

import {
  DeprecatedRevisionError,
  DisposedError,
  type Eviction,
  Fixed,
  Gradient,
  IdleTimeout,
  JobCancelledError,
  JobFailedError,
  JobNotFoundError,
  LeaderFirst,
  LeaderSelectorWarning,
  NetworkDirectoryError,
  NoEviction,
  OnDemand,
  OrderedReady,
  Parallel,
  Pool,
  PoolWarning,
  PoolWorkers,
  Resources,
  type Sample,
  type Sizing,
  type Startup,
  type Worker,
  WorkerKind,
  WorkerUnavailableError,
} from './index.ts';

// The wall time at which each fake clock starts.
const start = Date.UTC(2026, 0, 1);

const realStatfs = fsPromises.statfs;

type Statfs = (
  ...args: Parameters<typeof realStatfs>
) => ReturnType<typeof realStatfs>;

// The tests of a file run at the same time (ADR 0026 of @zukhruf/nx), so
// statfs of node:fs/promises is replaced once, for the whole process, by one
// that calls the fake of the onStatfs scope it runs in, or the real statfs
// outside any; syncBuiltinESMExports copies it to the named export that
// @zukhruf/fs imports. A fake that reaches the file system calls
// `realStatfs`, since the named export leads back to the replacement.
const mounts = new AsyncLocalStorage<Statfs>();
Object.assign(fsPromises, {
  statfs: (...args: Parameters<typeof realStatfs>) =>
    (mounts.getStore() ?? realStatfs)(...args),
});
syncBuiltinESMExports();

/** Runs `scope` with `statfs`: it answers the statfs calls of `scope`, and of each callback and promise started in it. */
function onStatfs<T>(statfs: Statfs, scope: () => T): T {
  return mounts.run(statfs, scope);
}

const queueMethods = [
  'send',
  'getQueues',
  'findJobs',
  'cancel',
  'getQueueStats',
  'fetch',
  'stop',
] as const;

type QueueMethod = (typeof queueMethods)[number];

type QueueFakes = Partial<
  Record<
    QueueMethod,
    (this: SqliteJobQueueThread, ...args: never[]) => Promise<unknown>
  >
>;

/** The method as a plain function, for a call with `Reflect.apply` that gives it its `this`. */
function readMethod(jobs: SqliteJobQueueThread, method: QueueMethod) {
  const found: unknown = Reflect.get(jobs, method);
  if (typeof found !== 'function') throw new TypeError(`No method ${method}`);
  return found;
}

// As statfs: each of these methods is replaced once, for the whole
// process, by one that calls the fake of the onQueue scope it runs in, or the
// real method outside any.
const queueFakes = new AsyncLocalStorage<QueueFakes>();
for (const method of queueMethods) {
  const real = readMethod(SqliteJobQueueThread.prototype, method);
  Object.assign(SqliteJobQueueThread.prototype, {
    [method](this: SqliteJobQueueThread, ...args: unknown[]): unknown {
      return Reflect.apply(queueFakes.getStore()?.[method] ?? real, this, args);
    },
  });
}

/** Runs `scope` with `fakes`: they answer the calls of the store's queue that `scope` makes, and each callback and promise started in it. */
function onQueue<T>(fakes: QueueFakes, scope: () => T): T {
  return queueFakes.run(fakes, scope);
}

/** Runs `scope` outside any fake: the calls of the store's queue that it makes reach the store. A fake reaches the store with it. */
function onRealQueue<T>(scope: () => T): T {
  return queueFakes.exit(scope);
}

// The queue of the kind that each host builds: "echo", revision 1.
const queue = 'echo.r1';

// The owner touches each running job every 5 s (src/store.ts TOUCH_INTERVAL).
const TOUCH_INTERVAL_MS = 5_000;

// How long a standby waits for a heartbeat of the owner before it ends it: the
// default leaseDuration of SqliteElection.
const LEASE_DURATION_MS = 15_000;

// The channel on which the owner hears of a new job of "echo", with the
// revision of its sender (ADR 0018).
const newJobs = 'echo.new-job';

// A host: a program that builds PoolWorkers of the "echo" kind on the store
// of argv[1], with the settings of argv[2], and reports to the test on JSON
// lines of stdout; the test sends its commands on lines of stdin.
// Its workers live in the host: run reports the job and answers with the
// host's pid after input.ms, throws input.fail, and never answers in the host
// whose pid is input.hangIn. A worker of a host with closeHangs never ends
// its close. "dispose" disposes the PoolWorkers; a lingering host then stays
// alive. A host with settings.call is a caller instead: it builds a Pool of
// the kind, runs that input (or only starts it, with settings.start), and
// reports once it sent the job.
const host = `
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { Fixed, NoEviction, Parallel, Pool, PoolWorkers, WorkerKind } from ${JSON.stringify(new URL('./index.ts', import.meta.url).href)};

const [store, json] = process.argv.slice(1);
const settings = JSON.parse(json);
const report = (value) =>
  new Promise((resolve) => process.stdout.write(JSON.stringify(value) + '\\n', resolve));
const commands = createInterface({ input: process.stdin });

if (settings.call) {
  const pool = new Pool({
    kind: new WorkerKind({ name: 'echo', revision: 1, policy: settings.policy ?? 'standard', retryLimit: settings.retryLimit, expireInSeconds: 60 }),
    store,
    clock: globalThis,
  });
  if (settings.start) await pool.start(settings.call);
  else void pool.run(settings.call).catch(() => {});
  void report({ called: true });
  setInterval(() => {}, 60_000);
  // "block" stops the event loop, as a busy program does: no JS runs, so no
  // SQLite transaction is open, and the kernel queues the connects.
  commands.on('line', (command) => {
    if (command === 'block')
      void report({ blocking: true }).then(() =>
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600_000),
      );
  });
} else {

class HostWorker {
  #exit = Promise.withResolvers();
  async run(input) {
    void report({ started: input.id });
    if (input.hangIn === process.pid) await new Promise(() => {});
    if (input.fail) throw new Error(input.fail);
    await sleep(input.ms ?? 0);
    return { host: process.pid, id: input.id };
  }
  exited() { return this.#exit.promise; }
  kill() { this.#exit.resolve(); }
  async close() {
    this.#exit.resolve();
    if (settings.closeHangs) await new Promise(() => {});
  }
}

let workers;
try {
  workers = new PoolWorkers({
    kind: new WorkerKind({ name: 'echo', revision: 1, policy: settings.policy ?? 'standard', retryLimit: settings.retryLimit, expireInSeconds: 60 }),
    store,
    clock: globalThis,
    create: () => {
      void report({ created: true });
      return new HostWorker();
    },
    size: new Fixed(settings.workers),
    startup: new Parallel(),
    eviction: new NoEviction(),
  });
} catch (error) {
  await report({ refused: error.name });
  process.exit(1);
}
void report({ constructed: true });
commands.once('line', async () => {
  // The host reads no more commands, so stdin keeps it alive no longer.
  commands.close();
  process.stdin.destroy();
  await workers[Symbol.asyncDispose]();
  if (settings.linger) setInterval(() => {}, 60_000);
  void report({ disposed: true });
});
}
`;

type Report =
  | { created: true }
  | { constructed: true }
  | { started: string }
  | { refused: string }
  | { disposed: true }
  | { called: true }
  | { blocking: true };

const reportKeys = [
  'created',
  'constructed',
  'started',
  'refused',
  'disposed',
  'called',
  'blocking',
];

function isReport(value: unknown): value is Report {
  return (
    typeof value === 'object' &&
    value !== null &&
    reportKeys.some((key) => key in value)
  );
}

function parseReport(line: string): Report {
  const report: unknown = JSON.parse(line);
  if (!isReport(report)) throw new TypeError(`Not a report: ${line}`);
  return report;
}

/** A host process and its reports; its disposal stops it when it still runs. */
class Host implements AsyncDisposable {
  readonly reports: Report[] = [];
  readonly process: Process<'pipe', 'pipe', 'inherit'>;

  constructor(started: Process<'pipe', 'pipe', 'inherit'>) {
    this.process = started;
    void this.#record();
  }

  async #record(): Promise<void> {
    for await (const line of this.process.lines()) {
      const report = parseReport(line);
      this.reports.push(report);
    }
  }

  /** Resolves with the first report that matches, as soon as it arrives. */
  report(
    match: (report: Report) => boolean,
    { signal }: { signal: AbortSignal },
  ): Promise<Report> {
    return untilAborted(this.#first(match), signal);
  }

  async #first(match: (report: Report) => boolean): Promise<Report> {
    for await (const line of this.process.lines()) {
      const report = parseReport(line);
      if (match(report)) return report;
    }
    throw new Error(
      `The host ended (${JSON.stringify(await this.process.ended)}) before the report`,
    );
  }

  send(command: string): void {
    this.process.stdin.write(`${command}\n`);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.process[Symbol.asyncDispose]();
  }
}

/** Starts a host on `store` with `settings`, and resolves once it runs. */
async function startHost(
  store: string,
  settings: {
    workers: number;
    retryLimit: number;
    policy?: 'standard' | 'exclusive';
    linger?: boolean;
    closeHangs?: boolean;
    call?: { id: string };
    start?: boolean;
  },
  cwd?: string,
): Promise<Host> {
  const command = new Command(
    process.execPath,
    [
      '--no-warnings',
      // No --input-type: the threads of the store take the host's flags,
      // and Node refuses --input-type in a thread. The import syntax makes
      // the script a module.
      '--eval',
      host,
      store,
      JSON.stringify(settings),
    ],
    {
      name: 'host',
      env: process.env,
      clock: globalThis,
      ...(cwd !== undefined && { cwd }),
    },
  );
  return new Host(await command.start({ stdin: 'pipe', stderr: 'inherit' }));
}

/** The kind that each host builds, as the host program does, for a Pool of the test. */
function hostKind(settings: {
  retryLimit: number;
}): WorkerKind<
  { id: string; ms?: number; fail?: string; hangIn?: number },
  { host: number; id: string }
> {
  return new WorkerKind({
    name: 'echo',
    revision: 1,
    policy: 'standard',
    retryLimit: settings.retryLimit,
    expireInSeconds: 60,
  });
}

/**
 * The test's own connection to the store, as a host that only sends. On a
 * fake clock it stamps its jobs with the time of the owner's clock.
 */
async function sender(store: string, clock?: TestClock) {
  // Opened as the queue's README opens a file: each commit synced, and no
  // busy timeout, so a write that meets the lock waits off the thread.
  const connection = open(store, {
    journal: new WriteAheadLog({ synchronous: 'full' }),
  });
  connection.exec('PRAGMA busy_timeout = 0');
  const jobs = await new SqliteJobQueue(new SqliteDatabase(connection), {
    supervise: false,
    schedule: false,
    ...(clock && { clock: bossClock(clock) }),
  }).start();
  return {
    jobs,
    [Symbol.asyncDispose]: async () => {
      try {
        await jobs.stop();
      } finally {
        connection.close();
      }
    },
  };
}

const owns = (report: Report) => 'created' in report;
const constructed = (report: Report) => 'constructed' in report;

describe('PoolWorkers', { concurrency: true }, () => {
  test('a host whose store is a postgres:// address is refused and opens no file', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    await using refused = await startHost(
      'postgres://localhost/pool',
      { workers: 1, retryLimit: 0 },
      folder.path,
    );

    const report = await refused.report((report) => 'refused' in report, {
      signal: t.signal,
    });

    assert.deepEqual(report, { refused: 'TypeError' });
    assert.equal((await refused.process.ended).exitCode, 1);
    assert.deepEqual(await readdir(folder.path, { recursive: true }), []);
  });

  test("a host whose kind's expireInSeconds the store refuses rejects its disposal with the store's failure", async () => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const host = new PoolWorkers({
      kind: new WorkerKind<{ id: string }, { id: string }>({
        name: 'echo',
        revision: 1,
        policy: 'standard',
        retryLimit: 0,
        expireInSeconds: 14 * 24 * 60 * 60 + 1,
      }),
      store: join(folder.path, 'store.sqlite'),
      clock: globalThis,
      create: new HeldWorkers().create,
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: new NoEviction(),
    });

    await assert.rejects(
      host[Symbol.asyncDispose](),
      /expiration cannot exceed 14 days/,
    );
  });

  test('of two hosts on one store, only the owner starts workers and runs the jobs', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    // Disposed after the hosts, so it removes the pipe of the last owner.
    await using _successor = succeedLastOwner(store);
    await using owner = await startHost(store, { workers: 2, retryLimit: 0 });
    await owner.report(owns, { signal: t.signal });
    await using standby = await startHost(store, {
      workers: 2,
      retryLimit: 0,
    });
    await standby.report(constructed, { signal: t.signal });
    await using pool = new Pool({
      kind: hostKind({ retryLimit: 0 }),
      store,
      clock: globalThis,
    });
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'];

    const outputs = await Promise.all(
      ids.map((id) => pool.run({ id, ms: 200 })),
    );

    assert.deepEqual(
      outputs,
      ids.map((id) => ({ host: owner.process.pid, id })),
    );
    assert.deepEqual(standby.reports, [{ constructed: true }]);
  });

  test("the owner creates the kind's queue with the kind's rules and a heartbeat of 10 s", async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    // Disposed after the hosts, so it removes the pipe of the last owner.
    await using _successor = succeedLastOwner(store);
    await using owner = await startHost(store, {
      workers: 1,
      retryLimit: 3,
      policy: 'exclusive',
    });
    await owner.report(owns, { signal: t.signal });
    await using sending = await sender(store);

    const id = await sending.jobs.send(queue, { input: { id: 'a' } });

    const [job] = await sending.jobs.findJobs(queue, { id: present(id) });
    assert.deepEqual(
      [
        job?.policy,
        job?.retryLimit,
        job?.expireInSeconds,
        job?.heartbeatSeconds,
      ],
      ['exclusive', 3, 60, 10],
    );
  });

  test('the owner completes a job with its output, and fails a job whose worker throws with its name and message', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    // Disposed after the hosts, so it removes the pipe of the last owner.
    await using _successor = succeedLastOwner(store);
    await using owner = await startHost(store, { workers: 2, retryLimit: 0 });
    await owner.report(owns, { signal: t.signal });
    await using pool = new Pool({
      kind: hostKind({ retryLimit: 0 }),
      store,
      clock: globalThis,
    });

    const [done, broken] = await Promise.allSettled([
      pool.run({ id: 'done' }),
      pool.run({ id: 'broken', fail: 'boom' }),
    ]);

    assert.deepEqual(done, {
      status: 'fulfilled',
      value: { host: owner.process.pid, id: 'done' },
    });
    assert.equal(broken.status, 'rejected');
    assert.ok(broken.reason instanceof JobFailedError);
    assert.deepEqual(broken.reason.cause, new Error('boom'));
  });

  test('with Fixed(2), the store never holds more than 2 active jobs, and holds 2 at once', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    // Disposed after the hosts, so it removes the pipe of the last owner.
    await using _successor = succeedLastOwner(store);
    await using owner = await startHost(store, { workers: 2, retryLimit: 0 });
    await owner.report(owns, { signal: t.signal });
    await using pool = new Pool({
      kind: hostKind({ retryLimit: 0 }),
      store,
      clock: globalThis,
    });
    await using sending = await sender(store);

    // The owner hears of each job while both workers are busy, and runs
    // longer than its backstop. The second job runs longer than the first,
    // so one worker becomes free while the other still runs.
    await Promise.all(
      (
        [
          ['a', 1_500],
          ['b', 2_200],
          ['c', 1_500],
          ['d', 1_500],
          ['e', 1_500],
        ] as const
      ).map(([id, ms]) => pool.run({ id, ms })),
    );

    const jobs = await settled(t, sending.jobs, 5);
    // A fetched job is active from its startedOn until its completedOn.
    const moments = jobs.flatMap(({ startedOn, completedOn }) => [
      { at: present(startedOn).getTime(), change: 1 },
      { at: present(completedOn).getTime(), change: -1 },
    ]);
    moments.sort((a, b) => a.at - b.at || a.change - b.change);
    let active = 0;
    let most = 0;
    for (const { change } of moments) most = Math.max(most, (active += change));
    assert.equal(most, 2);
  });

  test('after a SIGKILL of the owner while it runs a job, the standby owns and runs that job', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    // Disposed after the hosts, so it removes the pipe of the last owner.
    await using _successor = succeedLastOwner(store);
    await using owner = await startHost(store, { workers: 1, retryLimit: 1 });
    await owner.report(owns, { signal: t.signal });
    await using standby = await startHost(store, {
      workers: 1,
      retryLimit: 1,
    });
    await standby.report(constructed, { signal: t.signal });
    await using pool = new Pool({
      kind: hostKind({ retryLimit: 1 }),
      store,
      clock: globalThis,
    });
    const held = await pool.start({ id: 'held', hangIn: owner.process.pid });
    await owner.report((report) => 'started' in report, { signal: t.signal });

    owner.process.signal('SIGKILL');
    await owner.process.ended;

    // The job comes back by its heartbeat of 10 s, found by a supervise and
    // monitor pass each second: the defaults of 60 s miss this bound.
    assert.deepEqual(await held.result(), {
      host: standby.process.pid,
      id: 'held',
    });
  });

  test('an owner that disposes finishes its running job, then resigns while its process lives', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    // Disposed after the hosts, so it removes the pipe of the last owner.
    await using _successor = succeedLastOwner(store);
    await using owner = await startHost(store, {
      workers: 1,
      retryLimit: 0,
      linger: true,
    });
    await owner.report(owns, { signal: t.signal });
    await using standby = await startHost(store, {
      workers: 1,
      retryLimit: 0,
    });
    await standby.report(constructed, { signal: t.signal });
    await using pool = new Pool({
      kind: hostKind({ retryLimit: 0 }),
      store,
      clock: globalThis,
    });
    const running = await pool.start({ id: 'running', ms: 1_000 });
    await owner.report((report) => 'started' in report, { signal: t.signal });

    owner.send('dispose');
    await owner.report((report) => 'disposed' in report, { signal: t.signal });

    assert.deepEqual(await pool.run({ id: 'next' }), {
      host: standby.process.pid,
      id: 'next',
    });
    assert.deepEqual(await running.result(), {
      host: owner.process.pid,
      id: 'running',
    });
    assert.equal(
      await Promise.race([owner.process.ended, setImmediate('running')]),
      'running',
    );
  });

  test('an owner that disposes resigns once its running job ends, before its workers close', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    // Disposed after the hosts, so it removes the pipe of the last owner.
    await using _successor = succeedLastOwner(store);
    await using owner = await startHost(store, {
      workers: 1,
      retryLimit: 0,
      closeHangs: true,
    });
    await owner.report(owns, { signal: t.signal });
    await using standby = await startHost(store, {
      workers: 1,
      retryLimit: 0,
    });
    await standby.report(constructed, { signal: t.signal });
    await using pool = new Pool({
      kind: hostKind({ retryLimit: 0 }),
      store,
      clock: globalThis,
    });
    await using sending = await sender(store);
    const running = await pool.start({ id: 'running', ms: 500 });
    await owner.report((report) => 'started' in report, { signal: t.signal });

    owner.send('dispose');
    await standby.report(owns, { signal: t.signal });
    const [whenOwned] = await sending.jobs.findJobs(queue, { id: running.id });
    assert.equal(whenOwned?.state, 'completed');

    assert.deepEqual(await pool.run({ id: 'next' }), {
      host: standby.process.pid,
      id: 'next',
    });
    assert.deepEqual(await running.result(), {
      host: owner.process.pid,
      id: 'running',
    });
    assert.equal(
      owner.reports.some((report) => 'disposed' in report),
      false,
    );
  });

  test('a host that disposes its PoolWorkers exits by itself', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await using owner = await startHost(store, { workers: 1, retryLimit: 0 });
    await owner.report(owns, { signal: t.signal });

    owner.send('dispose');

    assert.equal(
      (await untilAborted(owner.process.ended, t.signal)).exitCode,
      0,
    );
  });
});

// The owner in the test process, with real worker processes on the real
// clock, and a Pool that sends the jobs.
describe('PoolWorkers lends its workers', { concurrency: true }, () => {
  test('an on-demand owner starts no worker until a job needs one, then reuses it', async () => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    const created: EchoWorker[] = [];
    await using workers = lending(store, {
      size: new Fixed(2),
      startup: new OnDemand(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new EchoWorker();
        worker.release();
        created.push(worker);
        return worker;
      },
    });
    await using pool = new Pool({ kind: echo(), store, clock: globalThis });
    await workers.ready();
    assert.equal(created.length, 0);

    assert.equal(await pool.run('one'), 'one');
    assert.equal(await pool.run('two'), 'two');
    assert.equal(created.length, 1);

    assert.deepEqual(
      await Promise.all([pool.run('a'), pool.run('b'), pool.run('c')]),
      ['a', 'b', 'c'],
    );
    assert.equal(created.length, 2);
  });

  test('a parallel owner starts every worker at once', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const created: EchoWorker[] = [];
    await using workers = lending(join(folder.path, 'store.sqlite'), {
      size: new Fixed(3),
      startup: new Parallel(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new EchoWorker();
        created.push(worker);
        return worker;
      },
    });
    // Nothing is ready yet, so only a parallel start reaches three workers.
    await waitFor(() => assert.equal(created.length, 3), {
      signal: t.signal,
      interval: 10,
    });
    for (const worker of created) worker.release();
    await workers.ready();
  });

  test('an ordered-ready owner starts each worker after the previous one is ready', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    await using clock = new TestClock(t, start);
    const created: EchoWorker[] = [];
    await using workers = lendingOn(clock, join(folder.path, 'store.sqlite'), {
      size: new Fixed(3),
      startup: new OrderedReady(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new EchoWorker();
        created.push(worker);
        return worker;
      },
    });
    await waitFor(() => assert.ok(created.length >= 1), {
      signal: t.signal,
      interval: 10,
    });
    // The owner does all it can do while the first worker warms up.
    await clock.tick(0);
    assert.equal(created.length, 1);

    present(created[0]).release();
    await waitFor(() => assert.ok(created.length >= 2), {
      signal: t.signal,
      interval: 10,
    });
    await clock.tick(0);
    assert.equal(created.length, 2);

    present(created[1]).release();
    await waitFor(() => assert.equal(created.length, 3), {
      signal: t.signal,
      interval: 10,
    });
    present(created[2]).release();
    await workers.ready();
  });

  test('a leader-first owner starts the others together once the first is ready, and replaces a crashed worker for the job that needs its slot', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    const gate = new Latch();
    class Gated extends EchoWorker {
      override async run(text: string): Promise<string> {
        if (text !== 'during warm-up') await gate.wait();
        return super.run(text);
      }
    }
    const created: EchoWorker[] = [];
    await using workers = lending(store, {
      size: new Fixed(3),
      startup: new LeaderFirst(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new Gated();
        created.push(worker);
        // Only the leader waits for the test; it models a cold cache.
        if (created.length > 1) worker.release();
        return worker;
      },
    });
    await using pool = new Pool({ kind: echo(), store, clock: globalThis });
    await waitFor(() => assert.equal(created.length, 1), {
      signal: t.signal,
      interval: 10,
    });
    const job = pool.run('during warm-up');
    // The owner lent the job the slot of the leader, whose worker it waits for.
    await waitFor(() => assert.equal(workers.stats.waiting, 1), {
      signal: t.signal,
      interval: 10,
    });
    assert.equal(created.length, 1, 'no worker may start beside the leader');

    present(created[0]).release();
    await workers.ready();
    assert.equal(created.length, 3);
    assert.equal(await job, 'during warm-up');

    process.kill(await present(created[1]).pid(), 'SIGKILL');
    await present(created[1]).exited();
    const jobs = ['0', '1', '2'].map((text) => pool.run(text));
    try {
      // Each job keeps its worker at the gate, so two jobs hold the two live
      // workers and the third needs the slot of the crashed one (#6754).
      await waitFor(() => assert.equal(workers.stats.lent, 3), {
        signal: t.signal,
        interval: 10,
      });
      assert.equal(created.length, 4);
      gate.open();
      assert.deepEqual(await Promise.all(jobs), ['0', '1', '2']);
    } finally {
      // A failed wait leaves jobs at the gate; they settle before the owner
      // disposes, so the wait's own error is the one reported.
      gate.open();
      await Promise.allSettled(jobs);
    }
  });

  test('a worker that fails to start fails the job waiting for it, and the next job starts another', async () => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    const created: EchoWorker[] = [];
    await using _workers = lending(store, {
      size: new Fixed(1),
      startup: new OnDemand(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new EchoWorker();
        if (created.length === 0) worker.fail();
        else worker.release();
        created.push(worker);
        return worker;
      },
    });
    await using pool = new Pool({ kind: echo(), store, clock: globalThis });

    await assert.rejects(pool.run('first'), {
      name: 'JobFailedError',
      cause: new Error('Echo worker exited'),
    });
    assert.equal(await pool.run('second'), 'second');
    assert.equal(created.length, 2);
  });

  void test.each(
    [
      [3, 64, 3],
      [8, 2.5, 2],
      [4, 0.5, 1],
    ] as const,
    ([cpus, gibFree, expected]) =>
      test(`a resources sizing runs ${expected} workers on ${cpus} CPUs with ${gibFree} GiB free: one worker per CPU while each finds its memory free, and at least one`, async () => {
        await using folder = await new TemporaryFiles().directory('pool-');
        const created: EchoWorker[] = [];
        await using workers = lending(join(folder.path, 'store.sqlite'), {
          size: new Resources({
            memoryPerWorker: 2 ** 30,
            computer: {
              availableParallelism: () => cpus,
              availableMemory: () => gibFree * 2 ** 30,
            },
          }),
          startup: new Parallel(),
          eviction: new NoEviction(),
          create: () => {
            const worker = new EchoWorker();
            worker.release();
            created.push(worker);
            return worker;
          },
        });
        await workers.ready();
        assert.equal(created.length, expected);
      }),
  );

  test('an owner keeps alive a worker it stops running while the sizing keeps it, and closes it once the sizing does not', async () => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    const created: EchoWorker[] = [];
    const sizing = new Steered();
    await using workers = lending(store, {
      size: sizing,
      startup: new Parallel(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new EchoWorker();
        worker.release();
        created.push(worker);
        return worker;
      },
    });
    await using pool = new Pool({ kind: echo(), store, clock: globalThis });
    await workers.ready();
    const run = (text: string) => pool.run(text);
    assert.deepEqual(await Promise.all([run('a'), run('b')]), ['a', 'b']);

    sizing.current = 1;
    assert.equal(await run('c'), 'c');
    sizing.current = 2;
    assert.deepEqual(await Promise.all([run('d'), run('e')]), ['d', 'e']);
    assert.equal(created.length, 2, 'the kept worker needed no new warm-up');
    assert.ok(created.every((worker) => !worker.dead));

    sizing.current = 1;
    sizing.kept = 1;
    assert.equal(await run('f'), 'f');
    await present(created[1]).exited();
    assert.equal(present(created[0]).dead, false);
    assert.equal(await run('g'), 'g');
    assert.equal(created.length, 2);
  });

  test('a job that started before the owner resized does not count toward the new size, and one after does', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    const sizing = new Steered();
    const slowStarted = new Latch();
    const resized = new Latch();
    // "slow" starts before "resize" resizes, and answers only after it. Both
    // orders are facts: the two workers warm up at their own pace, and a loaded
    // machine can swap two sleeps (#5845).
    class Resizing extends EchoWorker {
      override async run(text: string): Promise<string> {
        if (text === 'slow') {
          slowStarted.open();
          await resized.wait();
        }
        const echoed = await super.run(text);
        if (text === 'resize') {
          await slowStarted.wait();
          sizing.current = 1;
          resized.open();
        }
        return echoed;
      }
    }
    const created: EchoWorker[] = [];
    await using workers = lending(store, {
      size: sizing,
      startup: new Parallel(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new Resizing();
        created.push(worker);
        return worker;
      },
    });
    await using pool = new Pool({ kind: echo(), store, clock: globalThis });
    await waitFor(() => assert.equal(created.length, 2), {
      signal: t.signal,
      interval: 10,
    });
    // One at a time, so the store gives "slow" and "resize" first.
    const handles = await Array.fromAsync(
      ['slow', 'resize', 'sleep 10', 'sleep 10', 'sleep 10'],
      (text) => pool.start(text),
    );
    // The owner fetched "slow" and "resize" for its two workers, which warm up
    // until the test releases them. Waiting jobs make the times measurable once
    // "slow" ends.
    await waitFor(() => assert.equal(workers.stats.waiting, 2), {
      signal: t.signal,
      interval: 10,
    });
    for (const worker of created) worker.release();

    await Promise.all(handles.map((handle) => handle.result()));
    const [, beforeResize, afterResize] = sizing.samples;
    assert.equal(present(beforeResize).measurable, false);
    assert.equal(present(afterResize).measurable, true);
  });

  test('an eager owner replaces an idle worker that exits on its own, before any job needs it', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    const created: EchoWorker[] = [];
    await using workers = lending(store, {
      size: new Fixed(2),
      startup: new Parallel(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new EchoWorker();
        worker.release();
        created.push(worker);
        return worker;
      },
    });
    await using pool = new Pool({ kind: echo(), store, clock: globalThis });
    await workers.ready();

    process.kill(await present(created[0]).pid(), 'SIGKILL');
    await waitFor(() => assert.equal(created.length, 3), {
      signal: t.signal,
      interval: 10,
    });
    await present(created[2]).ready();

    assert.deepEqual(await Promise.all([pool.run('a'), pool.run('b')]), [
      'a',
      'b',
    ]);
    assert.equal(created.length, 3);
  });

  test('stats count the workers that start, wait idle or are lent, and the jobs that wait for one', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    const gate = new Latch();
    // A job holds its worker at the gate before it runs.
    class Gated extends EchoWorker {
      override async run(text: string): Promise<string> {
        await gate.wait();
        return super.run(text);
      }
    }
    const created: EchoWorker[] = [];
    await using workers = lending(store, {
      size: new Fixed(2),
      startup: new Parallel(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new Gated();
        created.push(worker);
        return worker;
      },
    });
    await using pool = new Pool({ kind: echo(), store, clock: globalThis });
    await using sending = await sender(store);
    const until = (stats: object) =>
      waitFor(() => assert.deepEqual(workers.stats, stats), {
        signal: t.signal,
        interval: 10,
      });
    await until({ starting: 2, idle: 0, lent: 0, waiting: 0 });

    // The owner takes two jobs for the workers that start; the third waits in
    // the store, not in the owner.
    const handles = await Array.fromAsync(['a', 'b', 'c'], (text) =>
      pool.start(text),
    );
    const jobs = handles.map((handle) => handle.result());
    try {
      await until({ starting: 2, idle: 0, lent: 0, waiting: 2 });
      assert.deepEqual(
        (await sending.jobs.findJobs(queue))
          .map(({ state }) => state)
          .toSorted(),
        ['active', 'active', 'created'],
      );

      for (const worker of created) worker.release();
      await until({ starting: 0, idle: 0, lent: 2, waiting: 0 });

      gate.open();
      assert.deepEqual(await Promise.all(jobs), ['a', 'b', 'c']);
      await until({ starting: 0, idle: 2, lent: 0, waiting: 0 });

      // A worker that exits is in no count, and its replacement starts after
      // the back-off.
      present(created[0]).kill();
      await until({ starting: 0, idle: 1, lent: 0, waiting: 0 });
      await until({ starting: 1, idle: 1, lent: 0, waiting: 0 });
      present(created[2]).release();
      await until({ starting: 0, idle: 2, lent: 0, waiting: 0 });
    } finally {
      // A failed count leaves jobs at the gate or before a worker that warms
      // up; they settle before the owner disposes, so the count's own error
      // is the one reported.
      for (const worker of created) if (!worker.dead) worker.release();
      gate.open();
      await Promise.allSettled(jobs);
    }
  });

  test('stats leave out a worker that exits while a job holds it, and a read keeps its values', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    const gate = new Latch();
    class Gated extends EchoWorker {
      override async run(text: string): Promise<string> {
        await gate.wait();
        return super.run(text);
      }
    }
    const created: EchoWorker[] = [];
    await using workers = lending(store, {
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new Gated();
        worker.release();
        created.push(worker);
        return worker;
      },
    });
    await using pool = new Pool({ kind: echo(), store, clock: globalThis });
    await workers.ready();
    const job = pool.run('late');
    try {
      await waitFor(
        () =>
          assert.deepEqual(workers.stats, {
            starting: 0,
            idle: 0,
            lent: 1,
            waiting: 0,
          }),
        { signal: t.signal, interval: 10 },
      );
      const before = workers.stats;

      present(created[0]).kill();
      await waitFor(
        () =>
          assert.deepEqual(workers.stats, {
            starting: 0,
            idle: 0,
            lent: 0,
            waiting: 0,
          }),
        { signal: t.signal, interval: 10 },
      );
      assert.deepEqual(before, { starting: 0, idle: 0, lent: 1, waiting: 0 });
      gate.open();
      await assert.rejects(job, {
        name: 'JobFailedError',
        cause: new Error('Echo worker exited'),
      });
    } finally {
      gate.open();
      await Promise.allSettled([job]);
    }
  });

  test('stats leave out an idle worker that exits from an on-demand owner', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    const created: EchoWorker[] = [];
    await using workers = lending(store, {
      size: new Fixed(1),
      startup: new OnDemand(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new EchoWorker();
        worker.release();
        created.push(worker);
        return worker;
      },
    });
    await using pool = new Pool({ kind: echo(), store, clock: globalThis });
    assert.equal(await pool.run('one'), 'one');
    assert.deepEqual(workers.stats, {
      starting: 0,
      idle: 1,
      lent: 0,
      waiting: 0,
    });

    present(created[0]).kill();
    await waitFor(
      () =>
        assert.deepEqual(workers.stats, {
          starting: 0,
          idle: 0,
          lent: 0,
          waiting: 0,
        }),
      { signal: t.signal, interval: 10 },
    );
  });

  test('a disposal that runs again or at the same time waits for the same end, and does not fail', async () => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const created: EchoWorker[] = [];
    const workers = lending(join(folder.path, 'store.sqlite'), {
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new EchoWorker();
        worker.release();
        created.push(worker);
        return worker;
      },
    });
    await workers.ready();

    await Promise.all([
      workers[Symbol.asyncDispose](),
      workers[Symbol.asyncDispose](),
    ]);
    await workers[Symbol.asyncDispose]();

    assert.ok(created.every((worker) => worker.dead));
  });

  test('a standby starts no worker, counts nothing in its stats, and is ready only once it owns', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    const options = (created: EchoWorker[]) => ({
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new EchoWorker();
        worker.release();
        created.push(worker);
        return worker;
      },
    });
    await using owner = lending(store, options([]));
    await owner.ready();
    const standbyWorkers: EchoWorker[] = [];
    // The real clock, which tells when the standby waits for the lease of the
    // owner: it campaigned, found the claim taken and connected to the owner.
    const standsBy = new Latch();
    const watched: WallClock = {
      Date,
      performance,
      setTimeout: (callback, ms) => {
        if (ms === LEASE_DURATION_MS) standsBy.open();
        return globalThis.setTimeout(callback, ms);
      },
      clearTimeout,
    };
    await using standby = lendingOn(watched, store, options(standbyWorkers));
    let owns = false;
    const ready = standby.ready().then(() => (owns = true));

    // The standby campaigns while the owner keeps its term.
    await untilAborted(standsBy.wait(), t.signal);
    assert.equal(owns, false);
    assert.equal(standbyWorkers.length, 0);
    assert.deepEqual(standby.stats, {
      starting: 0,
      idle: 0,
      lent: 0,
      waiting: 0,
    });

    await owner[Symbol.asyncDispose]();
    await untilAborted(ready, t.signal);
    assert.equal(standbyWorkers.length, 1);
    assert.deepEqual(standby.stats, {
      starting: 0,
      idle: 1,
      lent: 0,
      waiting: 0,
    });
  });

  test('an owner that hands over counts nothing in its stats while its workers still end', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    const ending = new Latch();
    // Ends only when the test lets it, as a helper that cleans up after its
    // signal.
    class SlowToEnd extends EchoWorker {
      override kill(): void {
        void ending.wait().then(() => super.kill());
      }

      override async close(): Promise<void> {
        await ending.wait();
        await super.close();
      }
    }
    const options = (create: () => EchoWorker) => ({
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: new NoEviction(),
      create: () => {
        const worker = create();
        worker.release();
        return worker;
      },
    });
    await using owner = lending(
      store,
      options(() => new SlowToEnd()),
    );
    await owner.ready();
    await using standby = lending(
      store,
      options(() => new EchoWorker()),
    );

    const handOver = owner[Symbol.asyncDispose]();
    try {
      await untilAborted(standby.ready(), t.signal);
      assert.deepEqual(owner.stats, {
        starting: 0,
        idle: 0,
        lent: 0,
        waiting: 0,
      });
    } finally {
      ending.open();
      await handOver;
    }
  });

  test('ready() rejects with the error of a worker that the startup starts and whose warm-up fails', async () => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const created: EchoWorker[] = [];
    await using workers = lending(join(folder.path, 'store.sqlite'), {
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new EchoWorker();
        if (created.length === 0) worker.fail();
        else worker.release();
        created.push(worker);
        return worker;
      },
    });

    await assert.rejects(workers.ready(), /Echo worker exited/);
  });

  test('a host that stops offering its workers before it owns rejects its ready()', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    const options = {
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new EchoWorker();
        worker.release();
        return worker;
      },
    };
    await using owner = lending(store, options);
    await owner.ready();
    const standby = lending(store, options);
    const ready = standby.ready();

    await standby[Symbol.asyncDispose]();

    await assert.rejects(untilAborted(ready, t.signal), { name: 'AbortError' });
  });

  test('disposing an owner while its startup runs rejects its ready(), stops every worker and starts no other', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const created: EchoWorker[] = [];
    const workers = lending(join(folder.path, 'store.sqlite'), {
      size: new Fixed(2),
      startup: new OrderedReady(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new EchoWorker();
        created.push(worker);
        return worker;
      },
    });
    await waitFor(() => assert.equal(created.length, 1), {
      signal: t.signal,
      interval: 10,
    });
    const ready = assert.rejects(workers.ready(), /Echo worker exited/);

    await workers[Symbol.asyncDispose]();

    await ready;
    assert.equal(created.length, 1, 'the second worker must never start');
    assert.ok(created.every((worker) => worker.dead));
  });
});

// Real worker processes on a fake clock: each job waits on the clock, so a
// window of two seconds takes no real time, and the time of each job is
// exact. Each sizing reads a plain computer, not the process, so the tests
// run at the same time. The claims of a sizing over many steps run on the
// sizing alone, fed by a model of the work, in climbing.test.ts; this test
// proves that the store, the owner and its workers follow the sizing. It runs
// Gradient, which reads both the start and the end of each job from the pool.
describe(
  'PoolWorkers sizes its workers on a fake clock',
  { concurrency: true },
  () => {
    test('a Gradient owner grows past its first two workers while a backlog of slow jobs waits', async (t) => {
      await using folder = await new TemporaryFiles().directory('pool-');
      const store = join(folder.path, 'store.sqlite');
      await using clock = new TestClock(t, start);
      let ended = 0;
      const changes = new Conditions();
      const created: EchoWorker[] = [];
      // The worker processes are the test's: their work holds the clock.
      await using _children = await clock.attach({
        idle: () => workersIdle(created),
      });
      await using workers = lendingOn(clock, store, {
        // Room for four workers: four CPUs, and memory for many more.
        size: new Gradient({
          memoryPerWorker: 1,
          computer: {
            availableParallelism: () => 4,
            availableMemory: () => 2 ** 40,
          },
        }),
        startup: new Parallel(),
        eviction: new NoEviction(),
        create: () => {
          // Each job takes 20 ms on the clock with any number of workers, so
          // every worker added pays.
          const worker = new Working(async () => {
            await delay(20, { clock, signal: undefined });
            ended++;
            changes.check();
          }, changes);
          worker.release();
          created.push(worker);
          return worker;
        },
      });
      await using pool = new Pool({ kind: echo(), store, clock });
      await workers.ready();
      assert.equal(created.length, 2);

      await Array.fromAsync({ length: 1500 }, () => pool.start('job'));
      await clock.until(changes.when(() => ended === 1500));
      const grown: number = created.length;
      assert.ok(grown > 2, `the owner started ${grown} workers`);
      // The step that tried a third worker kept it: a worker that a step tries
      // and closes would also count above.
      await untilExited(t, workers, created);
      assert.equal(
        present(created[2]).dead,
        false,
        'the owner closed the third worker, which paid',
      );
    });
  },
);

// The owner on a fake clock replaces the workers that exit, and backs off
// after an early exit or a failed warm-up. A minute cannot pass in a test:
// the test moves the timers instead. The clock also runs the owner's
// backstop, the passes of the owner's and the Pool's stores, a result's
// backstop and the election, so the tests count the timers of a back-off
// against a quiet moment in which no result waits.
describe('PoolWorkers backs off on a fake clock', { concurrency: true }, () => {
  test('an eager owner waits before it replaces a worker that exits early: 1 s, doubled for each early exit in a row, up to 60 s', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await using clock = new TestClock(t, start);
    const created: EchoWorker[] = [];
    // The worker processes are the test's: their work holds the clock.
    await using _children = await clock.attach({
      idle: () => workersIdle(created),
    });
    await using owner = lendingOn(clock, store, {
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new EchoWorker();
        worker.release();
        created.push(worker);
        return worker;
      },
    });
    await using pool = new Pool({ kind: echo(), store, clock });
    await owner.ready();

    // The early exits in a row.
    for (const wait of [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000]) {
      const known = created.length;
      const worker = present(created.at(-1));
      worker.kill();
      await worker.exited();
      await clock.tick(wait - 1);
      assert.deepEqual(
        owner.stats,
        { starting: 0, idle: 0, lent: 0, waiting: 0 },
        `the owner still waits at ${wait - 1} ms`,
      );
      // The step settles the warm-up of the worker that it starts.
      await clock.tick(1);
      assert.equal(holds(owner), 1, `the owner starts at ${wait} ms`);
      assert.equal(created.length, known + 1);
      assert.equal(await pool.run('up'), 'up');
    }
    assert.equal(created.length, 8);
  });

  test('a job fails at the exit of the program of its Coprocess worker, on a clock that stands still, while a child of the program holds stdout', async (t) => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await using clock = new TestClock(t, start);
    let closed = false;
    const worker = new HeldOutputWorker(() => {
      closed = true;
    });
    await using owner = lendingOn(clock, store, {
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: new NoEviction(),
      create: () => worker,
    });
    await using pool = new Pool({ kind: echo(), store, clock });
    await owner.ready();

    // Act
    const error = await pool.run('exit').catch((reason: unknown) => reason);

    // Assert
    assert.equal(closed, false);
    assert.ok(error instanceof JobFailedError);
    assert.match(
      error.cause.message,
      /Helper ended \(exit code 3\) before it sent a line/,
    );
  });

  test('an eager owner replaces an idle Coprocess worker after the back-off from the exit of its program, while a child of the program holds stdout', async (t) => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await using clock = new TestClock(t, start);
    const created: HeldOutputWorker[] = [];
    const closed: HeldOutputWorker[] = [];
    await using owner = lendingOn(clock, store, {
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new HeldOutputWorker(() => {
          closed.push(worker);
        });
        created.push(worker);
        return worker;
      },
    });
    await owner.ready();

    // Act
    await present(created[0]).endProgram();
    await clock.tick(999);
    const before = created.length;
    await clock.tick(1);
    const after = created.length;

    // Assert
    assert.deepEqual(closed, []);
    assert.deepEqual({ before, after }, { before: 1, after: 2 });
  });

  test('an eager owner starts a worker again after its warm-up fails: 1 s, doubled for each failure in a row, up to 60 s, so a warm worker waits before any job', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    await using clock = new TestClock(t, start);
    const created: EchoWorker[] = [];
    // The worker processes are the test's: their work holds the clock.
    await using _children = await clock.attach({
      idle: () => workersIdle(created),
    });
    const waits = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000];
    await using owner = lendingOn(clock, join(folder.path, 'store.sqlite'), {
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new EchoWorker();
        if (created.length < waits.length) worker.fail();
        else worker.release();
        created.push(worker);
        return worker;
      },
    });
    await assert.rejects(owner.ready(), /Echo worker exited/);

    // One more worker after each failure in a row.
    for (const wait of waits) {
      await present(created.at(-1)).exited();
      await waitFor(() => assert.equal(owner.stats.starting, 0), {
        signal: t.signal,
        interval: 5,
      });
      const started = created.length;
      await clock.tick(wait - 1);
      assert.deepEqual(
        owner.stats,
        { starting: 0, idle: 0, lent: 0, waiting: 0 },
        `the owner still waits at ${wait - 1} ms`,
      );
      // The step settles the warm-up of the new worker, which may fail: the
      // test counts the workers the owner created.
      await clock.tick(1);
      assert.equal(
        created.length,
        started + 1,
        `the owner starts at ${wait} ms`,
      );
    }

    await waitFor(() => assert.equal(owner.stats.idle, 1), {
      signal: t.signal,
      interval: 5,
    });
    assert.equal(created.length, waits.length + 1);
  });

  test('a leader-first owner whose leader fails its warm-up starts the others, then the slot of the leader again after the back-off, so every worker is warm before the first job', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    await using clock = new TestClock(t, start);
    const created: EchoWorker[] = [];
    // The worker processes are the test's: their work holds the clock.
    await using _children = await clock.attach({
      idle: () => workersIdle(created),
    });
    await using owner = lendingOn(clock, join(folder.path, 'store.sqlite'), {
      size: new Fixed(2),
      startup: new LeaderFirst(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new EchoWorker();
        if (created.length === 0) worker.fail();
        else worker.release();
        created.push(worker);
        return worker;
      },
    });
    await assert.rejects(owner.ready(), /Echo worker exited/);
    await waitFor(() => assert.equal(owner.stats.idle, 1), {
      signal: t.signal,
      interval: 5,
    });
    assert.equal(
      created.length,
      2,
      'the other worker starts once the leader failed',
    );

    await clock.tick(1_000);
    await waitFor(() => assert.equal(owner.stats.idle, 2), {
      signal: t.signal,
      interval: 5,
    });
    await clock.tick(60_000);
    assert.equal(created.length, 3, 'no worker starts twice');
    assert.deepEqual(owner.stats, {
      starting: 0,
      idle: 2,
      lent: 0,
      waiting: 0,
    });
  });

  test('a worker that a job starts in an eager owner and whose warm-up fails fails the job, and its slot backs off for the early exits in a row and starts again', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await using clock = new TestClock(t, start);
    const created: EchoWorker[] = [];
    // The worker processes are the test's: their work holds the clock.
    await using _children = await clock.attach({
      idle: () => workersIdle(created),
    });
    await using owner = lendingOn(clock, store, {
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new EchoWorker();
        if (created.length === 1) worker.fail();
        else worker.release();
        created.push(worker);
        return worker;
      },
    });
    await using pool = new Pool({ kind: echo(), store, clock });
    await owner.ready();
    // The Pool listens once its store started. The owner rests on its
    // backstop once its first fetch answered: ready() waits for its workers
    // only, and the fetch runs in the store's thread on real time.
    await pool.stats();
    await clock.tick(0);
    const quiet = clock.countTimers();
    // An early exit puts the slot in a back-off of 1 s.
    present(created[0]).kill();
    await present(created[0]).exited();

    // The job does not wait out the back-off: it starts a worker now, whose
    // warm-up fails. A job that waits anyway fails at the limit of the test,
    // t.signal, since the clock never moves.
    await assert.rejects(pool.run('now'), {
      name: 'JobFailedError',
      cause: new Error('Echo worker exited'),
    });
    assert.equal(created.length, 2);
    // The owner fails the job in the store, then rests on its backstop again.
    await waitFor(
      () =>
        assert.equal(
          clock.countTimers(),
          quiet + 1,
          'only the back-off of 2 s waits',
        ),
      { signal: t.signal, interval: 5 },
    );

    await clock.tick(1_999);
    assert.deepEqual(
      owner.stats,
      { starting: 0, idle: 0, lent: 0, waiting: 0 },
      'the second early exit in a row waits 2 s',
    );
    await clock.tick(1);
    await waitFor(() => assert.equal(owner.stats.idle, 1), {
      signal: t.signal,
      interval: 5,
    });
    assert.equal(created.length, 3);
  });

  test('a job that needs a slot in back-off after a failed warm-up starts its worker at once, and the back-off starts no other', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await using clock = new TestClock(t, start);
    const created: EchoWorker[] = [];
    // The worker processes are the test's: their work holds the clock.
    await using _children = await clock.attach({
      idle: () => workersIdle(created),
    });
    await using owner = lendingOn(clock, store, {
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new EchoWorker();
        if (created.length === 0) worker.fail();
        else worker.release();
        created.push(worker);
        return worker;
      },
    });
    await using pool = new Pool({ kind: echo(), store, clock });
    await assert.rejects(owner.ready(), /Echo worker exited/);
    // A failed warm-up puts the slot in a back-off of 1 s. The Pool listens
    // once its store started, and the owner rests on its backstop.
    await pool.stats();
    await waitFor(() => assert.equal(owner.stats.starting, 0), {
      signal: t.signal,
      interval: 5,
    });
    // The store's threads ask for their timers by message: the settle waits
    // until each has answered a round trip after its last one.
    await clock.tick(0);
    const quiet = clock.countTimers() - 1;

    // The timers do not move, so the job cannot wait out the back-off.
    assert.equal(await pool.run('now'), 'now');
    await waitFor(
      () =>
        assert.equal(
          clock.countTimers(),
          quiet,
          'the job ended the wait of the back-off',
        ),
      { signal: t.signal, interval: 5 },
    );
    await clock.tick(60_000);
    assert.equal(created.length, 2);
    assert.deepEqual(owner.stats, {
      starting: 0,
      idle: 1,
      lent: 0,
      waiting: 0,
    });
  });

  test('disposing an owner in the back-off after a failed warm-up leaves no timer on its clock and starts no worker', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    await using clock = new TestClock(t, start);
    const created: EchoWorker[] = [];
    // The worker processes are the test's: their work holds the clock.
    await using _children = await clock.attach({
      idle: () => workersIdle(created),
    });
    const owner = lendingOn(clock, join(folder.path, 'store.sqlite'), {
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new EchoWorker();
        worker.fail();
        created.push(worker);
        return worker;
      },
    });
    await assert.rejects(owner.ready(), /Echo worker exited/);
    await waitFor(() => assert.equal(owner.stats.starting, 0), {
      signal: t.signal,
      interval: 5,
    });

    await owner[Symbol.asyncDispose]();
    assert.equal(clock.countTimers(), 0);
    await clock.tick(60_000);
    assert.equal(created.length, 1);
  });

  test('an on-demand owner starts no worker after a failed warm-up until a job needs one, and that job starts one at once', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await using clock = new TestClock(t, start);
    const created: EchoWorker[] = [];
    // The worker processes are the test's: their work holds the clock.
    await using _children = await clock.attach({
      idle: () => workersIdle(created),
    });
    await using _owner = lendingOn(clock, store, {
      size: new Fixed(1),
      startup: new OnDemand(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new EchoWorker();
        if (created.length === 0) worker.fail();
        else worker.release();
        created.push(worker);
        return worker;
      },
    });
    await using pool = new Pool({ kind: echo(), store, clock });
    await assert.rejects(pool.run('first'), {
      name: 'JobFailedError',
      cause: new Error('Echo worker exited'),
    });

    await clock.tick(60_000);
    assert.equal(created.length, 1, 'no worker starts by itself');
    assert.equal(await pool.run('second'), 'second');
    assert.equal(created.length, 2);
  });

  test('a job that needs a slot in back-off starts its worker at once, and the back-off starts no other', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await using clock = new TestClock(t, start);
    const created: EchoWorker[] = [];
    // The worker processes are the test's: their work holds the clock.
    await using _children = await clock.attach({
      idle: () => workersIdle(created),
    });
    await using owner = lendingOn(clock, store, {
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new EchoWorker();
        worker.release();
        created.push(worker);
        return worker;
      },
    });
    await using pool = new Pool({ kind: echo(), store, clock });
    await owner.ready();
    present(created[0]).kill();
    await present(created[0]).exited();
    assert.deepEqual(owner.stats, {
      starting: 0,
      idle: 0,
      lent: 0,
      waiting: 0,
    });

    // The timers do not move, so the job cannot wait out the back-off. A job
    // that waits anyway fails at the limit of the test, t.signal.
    assert.equal(await pool.run('now'), 'now');
    await clock.tick(60_000);
    assert.equal(created.length, 2);
    assert.deepEqual(owner.stats, {
      starting: 0,
      idle: 1,
      lent: 0,
      waiting: 0,
    });
  });

  test('disposing an owner in back-off leaves no timer on its clock', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    await using clock = new TestClock(t, start);
    const created: EchoWorker[] = [];
    // The worker processes are the test's: their work holds the clock.
    await using _children = await clock.attach({
      idle: () => workersIdle(created),
    });
    const owner = lendingOn(clock, join(folder.path, 'store.sqlite'), {
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new EchoWorker();
        worker.release();
        created.push(worker);
        return worker;
      },
    });
    await owner.ready();
    // The owner rests on its backstop once its first fetch answered.
    await clock.tick(0);
    const before = clock.countTimers();
    present(created[0]).kill();
    await present(created[0]).exited();
    await waitFor(
      () =>
        assert.equal(
          clock.countTimers(),
          before + 1,
          'the back-off waits on a timer',
        ),
      { signal: t.signal, interval: 5 },
    );

    await owner[Symbol.asyncDispose]();
    assert.equal(clock.countTimers(), 0);
  });

  test('a worker that ran 10 minutes is replaced at once, and ends the back-off', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await using clock = new TestClock(t, start);
    const created: EchoWorker[] = [];
    // The worker processes are the test's: their work holds the clock.
    await using _children = await clock.attach({
      idle: () => workersIdle(created),
    });
    await using owner = lendingOn(clock, store, {
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new EchoWorker();
        worker.release();
        created.push(worker);
        return worker;
      },
    });
    await using pool = new Pool({ kind: echo(), store, clock });
    await owner.ready();
    present(created[0]).kill();
    await present(created[0]).exited();
    await clock.tick(1_000);
    assert.equal(await pool.run('up'), 'up');

    // The worker runs ten minutes on the clock.
    await clock.tick(600_000);
    present(created[1]).kill();
    await present(created[1]).exited();
    assert.equal(owner.stats.starting, 1);
  });

  test('a slot that the sizing stops keeping during its back-off starts no stray worker once the sizing runs it again', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await using clock = new TestClock(t, start);
    const created: EchoWorker[] = [];
    // The worker processes are the test's: their work holds the clock.
    await using _children = await clock.attach({
      idle: () => workersIdle(created),
    });
    const sizing = new Steered();
    await using owner = lendingOn(clock, store, {
      size: sizing,
      startup: new Parallel(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new EchoWorker();
        worker.release();
        created.push(worker);
        return worker;
      },
    });
    await using pool = new Pool({ kind: echo(), store, clock });
    await owner.ready();
    const run = (text: string) => pool.run(text);
    present(created[1]).kill();
    await present(created[1]).exited();
    // Slot 1 backs off: its worker is gone and no new one starts yet.
    assert.deepEqual(owner.stats, {
      starting: 0,
      idle: 1,
      lent: 0,
      waiting: 0,
    });

    sizing.current = 1;
    sizing.kept = 1;
    assert.equal(await run('a'), 'a');
    sizing.current = 2;
    sizing.kept = 2;
    assert.equal(await run('b'), 'b');
    assert.deepEqual(await Promise.all([run('c'), run('d')]), ['c', 'd']);
    assert.equal(created.length, 3);

    await clock.tick(60_000);
    assert.deepEqual(owner.stats, {
      starting: 0,
      idle: 2,
      lent: 0,
      waiting: 0,
    });
    // A stray worker would be created a microtask after its slot starts.
    await setImmediate();
    assert.equal(created.length, 3);
  });

  test('an eager owner that kills the worker of a cancelled job starts the next worker in its slot at once, and the cancels raise no back-off', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await using clock = new TestClock(t, start);
    const workers = new HeldWorkers();
    const created: HeldWorker[] = [];
    const kind = new WorkerKind<{ id: string }, { id: string }>({
      name: 'echo',
      revision: 1,
      policy: 'standard',
      retryLimit: 0,
      expireInSeconds: 60,
    });
    const owner = new PoolWorkers({
      kind,
      store,
      clock,
      create: () => {
        const worker = workers.create();
        created.push(worker);
        return worker;
      },
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: new NoEviction(),
    });
    try {
      await using pool = new Pool({ kind, store, clock });
      await owner.ready();

      // Each cancel kills the worker in the one slot at the next touch.
      const cancel = async (id: string) => {
        const job = await pool.start({ id });
        await untilRunning(t, workers, id);
        await job.cancel();
        await clock.tick(TOUCH_INTERVAL_MS);
        // The owner releases the slot in the same turn as it kills the worker.
        await waitFor(() => assert.ok(workers.killed(id)), {
          signal: t.signal,
          interval: 5,
        });
        const { starting, idle } = owner.stats;
        assert.equal(starting + idle, 1, `the slot of ${id} starts at once`);
      };
      await cancel('a');
      await cancel('b');
      await cancel('c');

      // A worker that exits by itself now waits the first back-off, 1 s, so
      // no cancel before it counted as an early exit.
      await waitFor(() => assert.equal(owner.stats.idle, 1), {
        signal: t.signal,
        interval: 5,
      });
      const crashed = present(created.at(-1));
      crashed.kill();
      await crashed.exited();
      await clock.tick(999);
      assert.deepEqual(owner.stats, {
        starting: 0,
        idle: 0,
        lent: 0,
        waiting: 0,
      });
      await clock.tick(1);
      // The worker is created a microtask after its slot starts.
      await setImmediate();
      assert.equal(created.length, 5);
    } finally {
      workers.answerAll();
      await owner[Symbol.asyncDispose]();
    }
  });

  test("an eager owner that kills the worker of a job at the kind's expireInSeconds starts its slot again after the back-off of an early exit", async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await using clock = new TestClock(t, start);
    const workers = new HeldWorkers();
    let created = 0;
    const kind = new WorkerKind<{ id: string }, { id: string }>({
      name: 'echo',
      revision: 1,
      policy: 'standard',
      retryLimit: 0,
      expireInSeconds: 7,
    });
    const owner = new PoolWorkers({
      kind,
      store,
      clock,
      create: () => {
        created++;
        return workers.create();
      },
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: new NoEviction(),
    });
    try {
      await using pool = new Pool({ kind, store, clock });
      await owner.ready();
      const hung = await pool.start({ id: 'hung' });
      await untilRunning(t, workers, 'hung');

      await clock.tick(7_000);
      // The owner releases the slot before the pool reads the failure.
      await assert.rejects(hung.result(), JobFailedError);
      assert.equal(workers.killed('hung'), true);
      await clock.tick(999);
      assert.deepEqual(owner.stats, {
        starting: 0,
        idle: 0,
        lent: 0,
        waiting: 0,
      });
      assert.equal(created, 1);
      await clock.tick(1);
      // The worker is created a microtask after its slot starts.
      await setImmediate();
      assert.equal(created, 2);
    } finally {
      workers.answerAll();
      await owner[Symbol.asyncDispose]();
    }
  });
});

// The owner on a fake clock keeps a job whose worker cannot serve now, and
// tries it again after a back-off.
describe(
  'PoolWorkers keeps a job whose worker cannot serve now, on a fake clock',
  { concurrency: true },
  () => {
    test('a job whose worker cannot warm up now waits 1 s, then 2 s, starts a new worker after each wait, and completes once one warms up', async (t) => {
      await using folder = await new TemporaryFiles().directory('pool-');
      await using clock = new TestClock(t, start);
      const workers = new BusyWorkers({ warmUps: 2, runs: 0 });
      await using owner = busyOwner(clock, folder.path, workers, {
        retryLimit: 0,
        expireInSeconds: 60,
      });
      await using pool = new Pool({
        kind: owner.kind,
        store: owner.store,
        clock,
      });
      await using sending = await sender(owner.store, clock);
      const job = await pool.start({ id: 'a' });
      await untilCreated(t, workers, 1);

      // One more worker after each wait.
      for (const wait of [1_000, 2_000]) {
        const created = workers.created.length;
        await clock.tick(wait - 1);
        assert.equal(
          workers.created.length,
          created,
          `the job still waits at ${wait - 1} ms`,
        );
        await clock.tick(1);
        await untilCreated(t, workers, created + 1);
      }

      assert.deepEqual(await job.result(), { id: 'a' });
      const [stored] = await sending.jobs.findJobs(queue);
      assert.deepEqual([stored?.state, stored?.retryCount], ['completed', 0]);
      assert.equal(workers.created.length, 3);
    });

    test('a job whose worker cannot run it now waits 1 s and runs again on the same worker, and no other worker starts', async (t) => {
      await using folder = await new TemporaryFiles().directory('pool-');
      await using clock = new TestClock(t, start);
      const workers = new BusyWorkers({ warmUps: 0, runs: 1 });
      await using owner = busyOwner(clock, folder.path, workers, {
        retryLimit: 0,
        expireInSeconds: 60,
      });
      await using pool = new Pool({
        kind: owner.kind,
        store: owner.store,
        clock,
      });
      await using sending = await sender(owner.store, clock);
      const job = await pool.start({ id: 'a' });
      await untilRuns(t, workers, 1);

      await clock.tick(999);
      assert.equal(workers.runs, 1, 'the job still waits at 999 ms');
      await clock.tick(1);

      assert.deepEqual(await job.result(), { id: 'a' });
      const [stored] = await sending.jobs.findJobs(queue);
      assert.deepEqual([stored?.state, stored?.retryCount], ['completed', 0]);
      assert.equal(workers.runs, 2);
      assert.equal(workers.created.length, 1);
    });

    test("a job whose worker cannot serve now stays active, and fails with the worker's error once the next wait would pass the kind's expireInSeconds", async (t) => {
      await using folder = await new TemporaryFiles().directory('pool-');
      await using clock = new TestClock(t, start);
      const workers = new BusyWorkers({ warmUps: 0, runs: Infinity });
      await using owner = busyOwner(clock, folder.path, workers, {
        retryLimit: 0,
        expireInSeconds: 60,
      });
      await using pool = new Pool({
        kind: owner.kind,
        store: owner.store,
        clock,
      });
      await using sending = await sender(owner.store, clock);
      const job = await pool.start({ id: 'a' });
      await untilRuns(t, workers, 1);

      // Runs at 0, 1, 3, 7, 15 and 31 s; the next wait, 32 s, would end at
      // 63 s, past the 60 s of the kind. The heartbeat of 10 s lapses unless
      // the owner touches the job.
      await clock.tick(30_999);
      const [waiting] = await sending.jobs.findJobs(queue);
      assert.deepEqual([waiting?.state, workers.runs], ['active', 5]);
      await clock.tick(1);

      await assert.rejects(job.result(), (error) => {
        assert.ok(error instanceof JobFailedError);
        assert.equal(error.cause.name, 'WorkerUnavailableError');
        assert.equal(error.cause instanceof WorkerUnavailableError, false);
        assert.equal(
          error.cause.message,
          `The worker cannot serve now: ${BUSY}`,
        );
        return true;
      });
      assert.equal(workers.runs, 6);
    });

    test("a job that waits when the owner's term ends fails its attempt with the worker's error, the store retries it by the kind's retryLimit, and the disposal waits for no back-off", async (t) => {
      await using folder = await new TemporaryFiles().directory('pool-');
      await using clock = new TestClock(t, start);
      const workers = new BusyWorkers({ warmUps: 0, runs: Infinity });
      await using owner = busyOwner(clock, folder.path, workers, {
        retryLimit: 1,
        expireInSeconds: 60,
      });
      await using pool = new Pool({
        kind: owner.kind,
        store: owner.store,
        clock,
      });
      await using sending = await sender(owner.store, clock);
      await pool.start({ id: 'a' });
      await untilRuns(t, workers, 1);
      await clock.tick(1_000);
      await untilRuns(t, workers, 2);

      // The job waits 2 s now. The clock stands still, so a disposal that
      // waited for the back-off would never end.
      await owner.dispose();
      await clock.tick(60_000);

      assert.equal(workers.runs, 2);
      // The next owner's fetch counts the retry.
      const [stored] = await sending.jobs.findJobs(queue);
      assert.deepEqual(
        [stored?.state, stored?.retryCount, stored?.output],
        [
          'retry',
          0,
          {
            name: 'WorkerUnavailableError',
            message: `The worker cannot serve now: ${BUSY}`,
          },
        ],
      );
    });

    test("a job whose worker fails with any other error fails at once, and the store retries it by the kind's retryLimit", async (t) => {
      await using folder = await new TemporaryFiles().directory('pool-');
      await using clock = new TestClock(t, start);
      const workers = new BusyWorkers({
        warmUps: 0,
        runs: 0,
        failure: 'Cannot read image',
      });
      await using owner = busyOwner(clock, folder.path, workers, {
        retryLimit: 1,
        expireInSeconds: 60,
      });
      await using pool = new Pool({
        kind: owner.kind,
        store: owner.store,
        clock,
      });
      await using sending = await sender(owner.store, clock);
      const job = await pool.start({ id: 'a' });

      // The clock stands still: no wait of the owner can end.
      await assert.rejects(job.result({ signal: t.signal }), (error) => {
        assert.ok(error instanceof JobFailedError);
        assert.deepEqual(error.cause, new Error('Cannot read image'));
        return true;
      });
      const [stored] = await sending.jobs.findJobs(queue);
      assert.deepEqual([stored?.state, stored?.retryCount], ['failed', 1]);
      assert.equal(workers.runs, 2);
    });

    test('a worker whose run throws a plain error stays: the next job runs on the same process, and no other worker starts', async (t) => {
      // Each run gives the id of the worker's process: "throw" as the message
      // of its error, "pid" as its output.
      class Throwing extends Pid {
        override async run(text: string): Promise<string> {
          if (text === 'throw') throw new Error(String(await this.pid()));
          return super.run(text);
        }
      }
      await using folder = await new TemporaryFiles().directory('pool-');
      const store = join(folder.path, 'store.sqlite');
      await using clock = new TestClock(t, start);
      let created = 0;
      await using _owner = lendingOn(clock, store, {
        size: new Fixed(1),
        startup: new OnDemand(),
        eviction: new NoEviction(),
        create: () => {
          created++;
          const worker = new Throwing({});
          worker.release();
          return worker;
        },
      });
      await using pool = new Pool({ kind: echo(), store, clock });
      const thrown = await pool.start('throw');
      const failure: unknown = await thrown
        .result({ signal: t.signal })
        .catch((error: unknown) => error);

      const next = await pool.start('pid');
      const pid = await next.result({ signal: t.signal });

      assert.ok(failure instanceof JobFailedError);
      assert.deepEqual(failure.cause, new Error(pid));
      assert.equal(created, 1);
    });
  },
);

// The owner on a fake clock closes an idle worker that its eviction lets go.
// A Pool on the same clock sends the jobs, and the owner hears of each at
// once, so a job runs while the clock stands still.
describe('PoolWorkers evicts on a fake clock', { concurrency: true }, () => {
  test('an idle worker closes once its idle timeout passes, and not 1 ms sooner, and the stats then count it nowhere', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    await using clock = new TestClock(t, start);
    const created: EchoWorker[] = [];
    // The worker processes are the test's: their work holds the clock.
    await using _children = await clock.attach({
      idle: () => workersIdle(created),
    });
    // The idle wait starts when the worker becomes ready, so the timers move
    // from before that.
    await using owner = lendingOn(clock, join(folder.path, 'store.sqlite'), {
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: new IdleTimeout({ after: 1_000 }),
      create: () => {
        const worker = new EchoWorker();
        worker.release();
        created.push(worker);
        return worker;
      },
    });
    await owner.ready();

    await clock.tick(999);
    assert.deepEqual(owner.stats, {
      starting: 0,
      idle: 1,
      lent: 0,
      waiting: 0,
    });
    assert.equal(present(created[0]).dead, false);

    await clock.tick(1);
    assert.deepEqual(owner.stats, {
      starting: 0,
      idle: 0,
      lent: 0,
      waiting: 0,
    });
    await present(created[0]).exited();
    assert.equal(created.length, 1);
  });

  test('a job that takes an idle worker before its idle timeout passes keeps it, and its end starts a new idle timeout', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await using clock = new TestClock(t, start);
    const created: EchoWorker[] = [];
    // The worker processes are the test's: their work holds the clock.
    await using _children = await clock.attach({
      idle: () => workersIdle(created),
    });
    const ends: number[] = [];
    await using owner = lendingOn(clock, store, {
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: new IdleTimeout({ after: 1_000 }),
      create: () => {
        const worker = new Held(() => Promise.resolve(), clock, ends);
        worker.release();
        created.push(worker);
        return worker;
      },
    });
    await using pool = new Pool({ kind: echo(), store, clock });
    await owner.ready();
    const first = clock.Date.now() + 1_000;
    // The Pool listens once its store started. The owner rests on its
    // backstop once its first fetch answered: ready() waits for its workers
    // only, and the fetch runs in the store's thread on real time.
    await pool.stats();
    await clock.tick(0);
    const quiet = clock.countTimers();

    await clock.tick(999);
    assert.equal(await pool.run('busy'), 'busy');
    // The worker idles again before the first idle timeout would end. As many
    // timers wait as before the job: the job stopped the first idle timeout,
    // and its end started one in its place.
    await waitFor(
      () =>
        assert.equal(
          clock.countTimers(),
          quiet,
          'the job must stop the idle timeout',
        ),
      { signal: t.signal, interval: 5 },
    );
    // The job stopped the first idle timeout: at its end the worker stays.
    await clock.tick(first - clock.Date.now());
    assert.deepEqual(
      owner.stats,
      { starting: 0, idle: 1, lent: 0, waiting: 0 },
      'the first idle timeout evicted the worker',
    );

    // The end of the job started a new idle timeout of 1 s.
    await clock.tick(present(ends[0]) + 999 - clock.Date.now());
    assert.deepEqual(owner.stats, {
      starting: 0,
      idle: 1,
      lent: 0,
      waiting: 0,
    });
    assert.equal(present(created[0]).dead, false);
    await clock.tick(1);
    assert.deepEqual(owner.stats, {
      starting: 0,
      idle: 0,
      lent: 0,
      waiting: 0,
    });
    await present(created[0]).exited();
    assert.equal(created.length, 1);
  });

  test('an owner does not evict a worker while a job holds it past its idle timeout, and the end of the job starts a new idle timeout', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await using clock = new TestClock(t, start);
    const created: EchoWorker[] = [];
    // The worker processes are the test's: their work holds the clock.
    await using _children = await clock.attach({
      idle: () => workersIdle(created),
    });
    const gate = new Latch();
    const ends: number[] = [];
    await using owner = lendingOn(clock, store, {
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: new IdleTimeout({ after: 1_000 }),
      create: () => {
        const worker = new Held(() => gate.wait(), clock, ends);
        worker.release();
        created.push(worker);
        return worker;
      },
    });
    await using pool = new Pool({ kind: echo(), store, clock });
    await owner.ready();
    const deadline = clock.Date.now() + 1_000;
    const held = await pool.start('held');
    try {
      await waitFor(() => assert.equal(owner.stats.lent, 1), {
        signal: t.signal,
        interval: 5,
      });
      await clock.tick(deadline + 1 - clock.Date.now());
      assert.equal(
        present(created[0]).dead,
        false,
        'the lent worker was evicted',
      );
      assert.deepEqual(owner.stats, {
        starting: 0,
        idle: 0,
        lent: 1,
        waiting: 0,
      });
    } finally {
      gate.open();
      assert.equal(await held.result(), 'held');
    }

    await clock.tick(present(ends[0]) + 999 - clock.Date.now());
    assert.deepEqual(owner.stats, {
      starting: 0,
      idle: 1,
      lent: 0,
      waiting: 0,
    });
    await clock.tick(1);
    assert.deepEqual(owner.stats, {
      starting: 0,
      idle: 0,
      lent: 0,
      waiting: 0,
    });
    await present(created[0]).exited();
  });

  void test.each(
    [
      { name: 'a parallel start', build: () => new Parallel() },
      { name: 'a leader-first start', build: () => new LeaderFirst() },
    ],
    ({ name, build }) =>
      test(`an evicted worker starts no replacement and no back-off, and a job then starts a worker at once, after ${name}`, async (t) => {
        const startup = build();
        await using folder = await new TemporaryFiles().directory('pool-');
        const store = join(folder.path, 'store.sqlite');
        await using clock = new TestClock(t, start);
        const created: EchoWorker[] = [];
        // The worker processes are the test's: their work holds the clock.
        await using _children = await clock.attach({
          idle: () => workersIdle(created),
        });
        await using owner = lendingOn(clock, store, {
          size: new Fixed(2),
          startup,
          eviction: new IdleTimeout({ after: 1_000 }),
          create: () => {
            const worker = new EchoWorker();
            worker.release();
            created.push(worker);
            return worker;
          },
        });
        await using pool = new Pool({ kind: echo(), store, clock });
        await owner.ready();

        await clock.tick(1_000);
        await Promise.all(created.map((worker) => worker.exited()));
        await clock.tick(60_000);
        assert.equal(created.length, 2, `${startup.constructor.name} replaced`);
        assert.deepEqual(owner.stats, {
          starting: 0,
          idle: 0,
          lent: 0,
          waiting: 0,
        });

        // The timers do not move, so a job that waits for a back-off fails at
        // the limit of the test, t.signal.
        assert.equal(await pool.run('now'), 'now');
        assert.equal(created.length, 3);
      }),
  );

  test('disposing an owner leaves no idle timeout on its clock', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    await using clock = new TestClock(t, start);
    const owner = lendingOn(clock, join(folder.path, 'store.sqlite'), {
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: new IdleTimeout({ after: 60_000 }),
      create: () => {
        const worker = new EchoWorker();
        worker.release();
        return worker;
      },
    });
    await owner.ready();

    await owner[Symbol.asyncDispose]();
    assert.equal(clock.countTimers(), 0);
  });

  test('an owner with no eviction keeps its idle workers', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    await using clock = new TestClock(t, start);
    const created: EchoWorker[] = [];
    // The worker processes are the test's: their work holds the clock.
    await using _children = await clock.attach({
      idle: () => workersIdle(created),
    });
    await using owner = lendingOn(clock, join(folder.path, 'store.sqlite'), {
      size: new Fixed(2),
      startup: new Parallel(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new EchoWorker();
        worker.release();
        created.push(worker);
        return worker;
      },
    });
    await owner.ready();

    await clock.tick(3_600_000);
    assert.deepEqual(owner.stats, {
      starting: 0,
      idle: 2,
      lent: 0,
      waiting: 0,
    });
    assert.ok(created.every((worker) => !worker.dead));
  });

  test('an owner does not evict a worker that the sizing keeps but does not run, and evicts it once the sizing runs it again', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await using clock = new TestClock(t, start);
    const created: EchoWorker[] = [];
    // The worker processes are the test's: their work holds the clock.
    await using _children = await clock.attach({
      idle: () => workersIdle(created),
    });
    const sizing = new Steered();
    // Only the job "held" waits at the gate.
    const gate = new Latch();
    const ends: number[] = [];
    await using owner = lendingOn(clock, store, {
      size: sizing,
      startup: new Parallel(),
      eviction: new IdleTimeout({ after: 1_000 }),
      create: () => {
        const worker = new Held(
          (text) => (text === 'held' ? gate.wait() : Promise.resolve()),
          clock,
          ends,
        );
        worker.release();
        created.push(worker);
        return worker;
      },
    });
    await using pool = new Pool({ kind: echo(), store, clock });
    await owner.ready();
    const run = (text: string) => pool.run(text);

    sizing.current = 1;
    assert.equal(await run('a'), 'a');
    // A job holds the worker the owner runs, so only the kept one is idle.
    const held = await pool.start('held');
    try {
      await waitFor(() => assert.equal(owner.stats.lent, 1), {
        signal: t.signal,
        interval: 5,
      });
      await clock.tick(5_000);
      assert.equal(
        present(created[1]).dead,
        false,
        'the kept worker was evicted',
      );
    } finally {
      gate.open();
      assert.equal(await held.result(), 'held');
    }

    sizing.current = 2;
    assert.equal(await run('b'), 'b');
    await clock.tick(present(ends.at(-1)) + 999 - clock.Date.now());
    assert.deepEqual(owner.stats, {
      starting: 0,
      idle: 2,
      lent: 0,
      waiting: 0,
    });
    await clock.tick(1);
    assert.deepEqual(owner.stats, {
      starting: 0,
      idle: 0,
      lent: 0,
      waiting: 0,
    });
    await Promise.all(created.map((worker) => worker.exited()));
    assert.equal(created.length, 2);
  });

  test('the owner aborts the signal of an idle wait when a job takes the worker, starts a new wait when the job ends, and aborts it at the disposal', async () => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    const signals: AbortSignal[] = [];
    // Whether the first idle wait was over when the job ran.
    const taken: boolean[] = [];
    class Watching extends EchoWorker {
      override async run(text: string): Promise<string> {
        taken.push(present(signals[0]).aborted);
        return super.run(text);
      }
    }
    await using owner = lending(store, {
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: {
        idle(busy: AbortSignal) {
          signals.push(busy);
        },
      },
      create: () => {
        const worker = new Watching();
        worker.release();
        return worker;
      },
    });
    await using pool = new Pool({ kind: echo(), store, clock: globalThis });
    await owner.ready();
    assert.equal(signals.length, 1);
    assert.equal(present(signals[0]).aborted, false);

    assert.equal(await pool.run('busy'), 'busy');
    assert.deepEqual(taken, [true], 'a job took the worker');
    assert.equal(signals.length, 2);
    assert.equal(present(signals[1]).aborted, false);

    await owner[Symbol.asyncDispose]();
    assert.equal(present(signals[1]).aborted, true);
  });

  test('a worker evicted after it ran 10 minutes ends the back-off', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await using clock = new TestClock(t, start);
    const created: EchoWorker[] = [];
    // The worker processes are the test's: their work holds the clock.
    await using _children = await clock.attach({
      idle: () => workersIdle(created),
    });
    // A job of the kind runs at most 60 s, so the worker idles for 11 minutes
    // before its eviction, in place of a job that holds it for 10.
    await using owner = lendingOn(clock, store, {
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: new IdleTimeout({ after: 660_000 }),
      create: () => {
        const worker = new EchoWorker();
        worker.release();
        created.push(worker);
        return worker;
      },
    });
    await using pool = new Pool({ kind: echo(), store, clock });
    await owner.ready();
    // An early exit starts the back-off.
    present(created[0]).kill();
    await present(created[0]).exited();
    await clock.tick(1_000);
    await waitFor(() => assert.equal(owner.stats.idle, 1), {
      signal: t.signal,
      interval: 5,
    });

    await clock.tick(660_000);
    await present(created[1]).exited();
    assert.equal(await pool.run('again'), 'again');

    present(created[2]).kill();
    await present(created[2]).exited();
    await clock.tick(999);
    assert.equal(holds(owner), 0, 'the owner still waits at 999 ms');
    // The last settle of the step waits for the warm-up, so the worker is warm.
    await clock.tick(1);
    assert.equal(holds(owner), 1, 'the owner starts at 1 s, not 2 s');
  });
});

// Which slot an owner lends to a job. A worker of these tests answers the
// line "pid" with its process id, so a test sees which worker ran the job.
describe('PoolWorkers lends in order', { concurrency: true }, () => {
  test('a job takes an idle worker before it starts or waits for one in a lower slot', async (t) => {
    await t.test(
      'an empty slot, whose worker the eviction let go',
      async (st) => {
        await using folder = await new TemporaryFiles().directory('pool-');
        const store = join(folder.path, 'store.sqlite');
        await using clock = new TestClock(st, start);
        const created: EchoWorker[] = [];
        // The worker processes are the test's: their work holds the clock.
        await using _children = await clock.attach({
          idle: () => workersIdle(created),
        });
        const first = new Latch();
        const second = new Latch();
        const holds: Record<string, Latch> = { first, second };
        await using owner = lendingOn(clock, store, {
          size: new Fixed(2),
          startup: new Parallel(),
          eviction: new IdleTimeout({ after: 30_000 }),
          create: () => {
            const worker = new Pid(holds);
            worker.release();
            created.push(worker);
            return worker;
          },
        });
        await using pool = new Pool({ kind: echo(), store, clock });
        await owner.ready();
        // Two jobs hold both workers. The first job ends, and the eviction lets
        // its idle worker go while the second job holds the other one.
        // A job of the kind runs at most 60 s, so the idle timeout lasts 30 s.
        const jobs = await Array.fromAsync(['first', 'second'], (text) =>
          pool.start(text),
        );
        await waitFor(() => assert.equal(owner.stats.lent, 2), {
          signal: st.signal,
          interval: 5,
        });
        first.open();
        await present(jobs[0]).result();
        // The touches of the second job answer while the clock moves.
        await clock.tick(30_000);
        await present(created[0]).exited();
        second.open();
        await present(jobs[1]).result();

        assert.equal(
          await pool.run('pid'),
          String(await present(created[1]).pid()),
        );
        assert.equal(created.length, 2);
      },
    );

    await t.test('a slot whose worker ended', async () => {
      await using folder = await new TemporaryFiles().directory('pool-');
      const store = join(folder.path, 'store.sqlite');
      const created: EchoWorker[] = [];
      await using _owner = lending(store, {
        size: new Fixed(2),
        startup: new OnDemand(),
        eviction: new NoEviction(),
        create: () => {
          const worker = new Pid({});
          worker.release();
          created.push(worker);
          return worker;
        },
      });
      await using pool = new Pool({ kind: echo(), store, clock: globalThis });
      assert.deepEqual(await Promise.all([pool.run('a'), pool.run('b')]), [
        'a',
        'b',
      ]);
      present(created[0]).kill();
      await present(created[0]).exited();

      assert.equal(
        await pool.run('pid'),
        String(await present(created[1]).pid()),
      );
      assert.equal(created.length, 2);
    });

    await t.test('a slot in a back-off', async (st) => {
      await using folder = await new TemporaryFiles().directory('pool-');
      const store = join(folder.path, 'store.sqlite');
      await using clock = new TestClock(st, start);
      const created: EchoWorker[] = [];
      // The worker processes are the test's: their work holds the clock.
      await using _children = await clock.attach({
        idle: () => workersIdle(created),
      });
      await using owner = lendingOn(clock, store, {
        size: new Fixed(2),
        startup: new Parallel(),
        eviction: new NoEviction(),
        create: () => {
          const worker = new Pid({});
          worker.release();
          created.push(worker);
          return worker;
        },
      });
      await using pool = new Pool({ kind: echo(), store, clock });
      await owner.ready();
      present(created[0]).kill();
      await present(created[0]).exited();

      assert.equal(
        await pool.run('pid'),
        String(await present(created[1]).pid()),
      );
      assert.equal(created.length, 2);
    });

    await t.test('a slot whose worker still warms up', async (st) => {
      await using folder = await new TemporaryFiles().directory('pool-');
      const store = join(folder.path, 'store.sqlite');
      const created: EchoWorker[] = [];
      await using owner = lending(store, {
        size: new Fixed(2),
        startup: new Parallel(),
        eviction: new NoEviction(),
        create: () => {
          const worker = new Pid({});
          if (created.length > 0) worker.release();
          created.push(worker);
          return worker;
        },
      });
      await using pool = new Pool({ kind: echo(), store, clock: globalThis });
      // ready() waits for the warm-up that never ends, so it can only reject:
      // an owner whose store failed to open never has an idle worker.
      const failed = new AbortController();
      owner.ready().catch((error: unknown) => failed.abort(error));
      try {
        await waitFor(() => assert.ok(owner.stats.idle > 0), {
          signal: AbortSignal.any([st.signal, failed.signal]),
          interval: 10,
        });

        assert.equal(
          await pool.run('pid'),
          String(await present(created[1]).pid()),
        );
        assert.equal(created.length, 2);
      } finally {
        present(created[0]).release();
      }
    });
  });

  test('jobs one at a time stay on the lowest idle worker, so the owner evicts the higher idle workers', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await using clock = new TestClock(t, start);
    const created: EchoWorker[] = [];
    // The worker processes are the test's: their work holds the clock.
    await using _children = await clock.attach({
      idle: () => workersIdle(created),
    });
    await using owner = lendingOn(clock, store, {
      size: new Fixed(3),
      startup: new Parallel(),
      eviction: new IdleTimeout({ after: 1_000 }),
      create: () => {
        const worker = new Pid({});
        worker.release();
        created.push(worker);
        return worker;
      },
    });
    await using pool = new Pool({ kind: echo(), store, clock });
    await owner.ready();

    for (let job = 0; job < 4; job++) {
      await clock.tick(500);
      assert.equal(
        await pool.run('pid'),
        String(await present(created[0]).pid()),
      );
    }
    await Promise.all([
      present(created[1]).exited(),
      present(created[2]).exited(),
    ]);
    assert.deepEqual(owner.stats, {
      starting: 0,
      idle: 1,
      lent: 0,
      waiting: 0,
    });
    assert.equal(present(created[0]).dead, false);
    assert.equal(created.length, 3);
  });

  test('an eager owner replaces a worker that exits during a job once the job ends, after the back-off of an early exit', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await using clock = new TestClock(t, start);
    const created: EchoWorker[] = [];
    // The worker processes are the test's: their work holds the clock.
    await using _children = await clock.attach({
      idle: () => workersIdle(created),
    });
    // The job kills its own worker, as a job with its own time limit does.
    class SelfEnding extends EchoWorker {
      override async run(text: string): Promise<string> {
        this.kill();
        await this.exited();
        return text;
      }
    }
    await using owner = lendingOn(clock, store, {
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new SelfEnding();
        worker.release();
        created.push(worker);
        return worker;
      },
    });
    await using pool = new Pool({ kind: echo(), store, clock });
    await owner.ready();

    assert.equal(await pool.run('done'), 'done');
    await clock.tick(999);
    assert.deepEqual(owner.stats, {
      starting: 0,
      idle: 0,
      lent: 0,
      waiting: 0,
    });
    // The passes of the Pool's store end on the clock at the same moment,
    // and the event loop turns between them, so the worker may be warm.
    await clock.tick(1);
    assert.equal(holds(owner), 1, 'the owner starts at 1 s');
    // The worker is created a microtask after its slot starts.
    await setImmediate();
    assert.equal(created.length, 2);
  });

  test('a job takes an empty slot before a slot in back-off', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await using clock = new TestClock(t, start);
    const created: EchoWorker[] = [];
    // The worker processes are the test's: their work holds the clock.
    await using _children = await clock.attach({
      idle: () => workersIdle(created),
    });
    let started = false;
    class Starting extends EchoWorker {
      override run(text: string): Promise<string> {
        started = true;
        return super.run(text);
      }
    }
    // A job of the kind runs at most 60 s, so the eviction lets an idle worker
    // go after 30 s.
    await using owner = lendingOn(clock, store, {
      size: new Fixed(2),
      startup: new Parallel(),
      eviction: new IdleTimeout({ after: 30_000 }),
      create: () => {
        const worker = new Starting();
        worker.release();
        created.push(worker);
        return worker;
      },
    });
    await using pool = new Pool({ kind: echo(), store, clock });
    await owner.ready();
    // A job holds the first worker while the eviction lets the idle second
    // one go, which leaves its slot empty.
    const held = await pool.start('hang');
    await waitFor(() => assert.ok(started, 'the job runs'), {
      signal: t.signal,
      interval: 5,
    });
    // The touches of the job answer while the clock moves.
    await clock.tick(30_000);
    await present(created[1]).exited();
    // An early exit during the job puts the first slot in a back-off of 1 s
    // once the job ends.
    present(created[0]).kill();
    await assert.rejects(held.result(), {
      name: 'JobFailedError',
      cause: new Error('Echo worker exited'),
    });

    assert.equal(await pool.run('empty'), 'empty');
    assert.equal(created.length, 3);
    await clock.tick(1_000);
    // The worker is created a microtask after its slot starts.
    await setImmediate();
    assert.equal(created.length, 4, 'the back-off starts its own worker');
  });
});

// A store that fails in the background: another connection renames the jobs
// table of the store's file away, as a program that breaks the file would, so
// each statement on it fails at once with 'no such table', and the rename back
// mends the store. A lock that another program holds is no failure: a write
// waits for it (sqlite-queue ADR 0009).
function hideJobs(store: string): Disposable {
  const breaker = open(store);
  breaker.exec('ALTER TABLE pgboss_job RENAME TO pgboss_job_away');
  return {
    [Symbol.dispose]() {
      if (!breaker.isOpen) return;
      breaker.exec('ALTER TABLE pgboss_job_away RENAME TO pgboss_job');
      breaker.close();
    },
  };
}

describe('PoolWorkers when its store fails', () => {
  test('a failure of the store in the background is a PoolWarning of the queue, a fetch that fails is a PoolWarning of the fetch, each with its code, the queue and the failure as its cause, and the owner keeps owning', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    // A kind of its own, so the warnings of its queue are this test's alone.
    const kind = echo('fetch-fails');
    await using owner = new PoolWorkers({
      kind,
      store,
      clock: globalThis,
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new EchoWorker();
        worker.release();
        return worker;
      },
    });
    await owner.ready();
    const warnings: Error[] = [];
    const onWarning = (warning: Error) => {
      if (
        warning instanceof PoolWarning &&
        warning.detail === `queue: ${kind.queue}` &&
        /no such table/.test(warning.message)
      )
        warnings.push(warning);
    };
    const failed = (what: string) =>
      warnings.find((warning) => warning.message.startsWith(what));
    const passFailed = 'The queue of the store failed, and the pool goes on';
    const fetchFailed = 'A fetch failed, and the owner waits for the backstop';
    process.on('warning', onWarning);
    using hidden = hideJobs(store);
    try {
      // A pass of the queue's supervisor and the owner's fetch each fail.
      await waitFor(
        () => {
          assert.ok(failed(passFailed), 'a pass failed');
          assert.ok(failed(fetchFailed), 'a fetch failed');
        },
        { signal: t.signal, interval: 50 },
      );
      hidden[Symbol.dispose]();
      for (const [code, message] of [
        ['ZUKHRUF_POOL_QUEUE_ERROR', passFailed],
        ['ZUKHRUF_POOL_FETCH_FAILED', fetchFailed],
      ] as const) {
        const warning = failed(message);
        assert.ok(warning instanceof PoolWarning, code);
        assert.deepEqual(Object.assign({}, warning), {
          name: 'PoolWarning',
          code,
          detail: `queue: ${kind.queue}`,
        });
        assert.ok(Error.isError(warning.cause));
        assert.match(warning.cause.message, /no such table/);
        assert.equal(warning.message, `${message}: ${warning.cause.message}`);
      }

      // Built once the table is back, so only the owner's store fails.
      await using pool = new Pool({ kind, store, clock: globalThis });
      assert.equal(await pool.run('after'), 'after');
    } finally {
      process.off('warning', onWarning);
    }
  });

  test('a failure of the store in the background of a Pool is a PoolWarning with its code, the queue and the failure as its cause', async (t) => {
    // Arrange: no PoolWorkers, so only the Pool's store fails. A kind of its
    // own, so the warnings of its queue are this test's alone.
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    const kind = echo('pass-fails');
    await using pool = new Pool({ kind, store, clock: globalThis });
    await pool.start('waits');
    const warnings: Error[] = [];
    const onWarning = (warning: Error) => {
      if (
        warning instanceof PoolWarning &&
        warning.detail === `queue: ${kind.queue}` &&
        /no such table/.test(warning.message)
      )
        warnings.push(warning);
    };
    process.on('warning', onWarning);
    using hidden = hideJobs(store);
    try {
      // Act: a pass of the Pool's queue fails. The notify of the start's new
      // job may fail too, with a warning of its own.
      const passFailed = (warning: Error) =>
        warning.message.startsWith(
          'The queue of the store failed, and the pool goes on',
        );
      await waitFor(
        () => assert.ok(warnings.some(passFailed), 'a pass failed'),
        { signal: t.signal, interval: 50 },
      );
      hidden[Symbol.dispose]();

      // Assert
      const warning = warnings.find(passFailed);
      assert.ok(warning instanceof PoolWarning);
      assert.deepEqual(Object.assign({}, warning), {
        name: 'PoolWarning',
        code: 'ZUKHRUF_POOL_QUEUE_ERROR',
        detail: `queue: ${kind.queue}`,
      });
      assert.ok(Error.isError(warning.cause));
      assert.equal(
        warning.message,
        `The queue of the store failed, and the pool goes on: ${warning.cause.message}`,
      );
      const others = warnings.filter(
        (each) =>
          !(
            each instanceof PoolWarning &&
            ['ZUKHRUF_POOL_QUEUE_ERROR', 'ZUKHRUF_POOL_NOTIFY_FAILED'].includes(
              each.code,
            )
          ),
      );
      assert.deepEqual(others, [], 'only the pass and the notify fail');
    } finally {
      process.off('warning', onWarning);
    }
  });

  test('a touch that fails is a PoolWarning with its code, the queue and the job, and the failure as its cause, and the job keeps its worker', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    const gate = new Latch();
    let started = 0;
    class Gated extends EchoWorker {
      override async run(text: string): Promise<string> {
        started = performance.now();
        await gate.wait();
        return super.run(text);
      }
    }
    const created: EchoWorker[] = [];
    await using owner = lending(store, {
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new Gated();
        worker.release();
        created.push(worker);
        return worker;
      },
    });
    await owner.ready();
    // The sender ends before the failure, as a program that started the job
    // and exited, so only the owner's store fails.
    let kept: string;
    {
      await using pool = new Pool({ kind: echo(), store, clock: globalThis });
      ({ id: kept } = await pool.start('kept'));
    }
    await waitFor(() => assert.ok(started > 0, 'the job runs'), {
      signal: t.signal,
      interval: 10,
    });
    const warnings: Error[] = [];
    const onWarning = (warning: Error) => {
      if (
        warning instanceof PoolWarning &&
        warning.code === 'ZUKHRUF_POOL_TOUCH_FAILED' &&
        warning.detail.endsWith(`\njob: ${kept}`)
      )
        warnings.push(warning);
    };
    process.on('warning', onWarning);
    using hidden = hideJobs(store);
    try {
      // The first touch comes 5 s after the fetch, and fails.
      await waitFor(() => assert.ok(warnings.length > 0, 'a touch failed'), {
        signal: t.signal,
        interval: 50,
      });
      hidden[Symbol.dispose]();
      const [warning] = warnings;
      assert.ok(warning instanceof PoolWarning);
      assert.deepEqual(Object.assign({}, warning), {
        name: 'PoolWarning',
        code: 'ZUKHRUF_POOL_TOUCH_FAILED',
        detail: `queue: ${echo().queue}\njob: ${kept}`,
      });
      assert.ok(Error.isError(warning.cause));
      assert.match(
        warning.message,
        /^A touch failed, and the next touch tries again: .*no such table/,
      );

      // The store may still fail the job before its worker answers, as
      // pg-boss does when a heartbeat lapses. Either way the worker stays,
      // and runs the next job.
      gate.open();
      await using pool = new Pool({ kind: echo(), store, clock: globalThis });
      await Promise.allSettled([pool.handle(kept).result()]);
      assert.equal(await pool.run('next'), 'next');
      assert.equal(created.length, 1, 'the owner killed the worker of the job');
    } finally {
      gate.open();
      process.off('warning', onWarning);
    }
  });

  test('a settle that fails is a PoolWarning with its code, the queue and the job, and the failure as its cause, the job lapses by its heartbeat, and the owner runs the next job', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    const gate = new Latch();
    class Gated extends EchoWorker {
      override async run(text: string): Promise<string> {
        if (text === 'lapsed') {
          await gate.wait();
        }
        return super.run(text);
      }
    }
    await using owner = lending(store, {
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new Gated();
        worker.release();
        return worker;
      },
    });
    await using pool = new Pool({ kind: echo(), store, clock: globalThis });
    await owner.ready();
    const lapsed = await pool.start('lapsed');
    await waitFor(() => assert.equal(owner.stats.lent, 1), {
      signal: t.signal,
      interval: 10,
    });
    const warnings: Error[] = [];
    const onWarning = (warning: Error) => {
      if (
        warning instanceof PoolWarning &&
        warning.code === 'ZUKHRUF_POOL_SETTLE_FAILED' &&
        warning.detail.endsWith(`\njob: ${lapsed.id}`)
      )
        warnings.push(warning);
    };
    process.on('warning', onWarning);
    using hidden = hideJobs(store);
    try {
      // The worker answers while the table is away: the owner's complete
      // fails.
      gate.open();
      await waitFor(() => assert.ok(warnings.length > 0, 'the settle failed'), {
        signal: t.signal,
        interval: 50,
      });
      hidden[Symbol.dispose]();
      const [warning] = warnings;
      assert.equal(warnings.length, 1);
      assert.ok(warning instanceof PoolWarning);
      assert.deepEqual(Object.assign({}, warning), {
        name: 'PoolWarning',
        code: 'ZUKHRUF_POOL_SETTLE_FAILED',
        detail: `queue: ${echo().queue}\njob: ${lapsed.id}`,
      });
      assert.ok(Error.isError(warning.cause));
      assert.match(
        warning.message,
        /^A settle failed, and the job lapses by its heartbeat: .*no such table/,
      );

      // No owner touches the job any more, so its heartbeat of 10 s lapses
      // and the store fails it, as the kind runs a job only once.
      await assert.rejects(lapsed.result(), (error) => {
        assert.ok(error instanceof JobFailedError);
        assert.deepEqual(error.cause, new Error('job heartbeat timeout'));
        return true;
      });
      assert.equal(await pool.run('next'), 'next');
    } finally {
      gate.open();
      process.off('warning', onWarning);
    }
  });
});

// A wait in real time for the I/O of a campaign that the clock started.
const CAMPAIGN_IO_MS = 100;

describe('PoolWorkers when its campaign fails', () => {
  test('a host whose campaign fails warns with a LeaderSelectorWarning, stays unready, campaigns again 2 s to 4.4 s after each failure on its clock, and owns once the fault is gone', async (t) => {
    // Arrange: a folder at the path of the claim file, so the election cannot
    // open its claim: a fault of the file system that no operation exposes.
    await using folder = await new TemporaryFiles().directory('pool-');
    const claim = join(folder.path, 'echo.claim');
    await mkdir(claim);
    await using clock = new TestClock(t, start);
    // A listener, not a mock of process.emitWarning, which the tests that
    // run beside this one share. The warning comes a tick after the failure,
    // and the clock moves only after a turn of the event loop, so `at` is
    // the time of the failure.
    const failures: { warning: unknown; at: number }[] = [];
    const changes = new Conditions();
    const onWarning = (warning: Error) => {
      if (
        warning instanceof LeaderSelectorWarning &&
        warning.detail === `election: ${claim}`
      ) {
        failures.push({ warning, at: clock.Date.now() });
        changes.check();
      }
    };
    process.on('warning', onWarning);
    using listening = new DisposableStack();
    listening.defer(() => {
      process.off('warning', onWarning);
    });
    await using host = new HeldWorkers().offer(
      clock,
      join(folder.path, 'store.sqlite'),
      echoKind(1),
    );
    const ready = host.offered.ready();
    // The clock runs one timer at a time and stands still while the campaign
    // that a timer started runs its real I/O, until the next campaign: it
    // gives the time of that campaign on the clock. The wait after a failure
    // is random, so a window of the clock would also run the campaign after.
    const nextCampaign = (campaigned: () => boolean) =>
      waitFor(
        async () => {
          if (campaigned()) return clock.Date.now();
          await clock.next();
          assert.fail('No campaign yet');
        },
        { signal: t.signal, interval: CAMPAIGN_IO_MS },
      );

    // Act: two campaigns fail, and then the fault is gone: the next campaign
    // creates the claim file. The first campaign needs no move of the clock.
    await untilAborted(
      changes.when(() => failures.length === 1),
      t.signal,
    );
    await nextCampaign(() => failures.length >= 2);
    const stillUnready = await Promise.race([
      ready.then(
        () => false,
        () => false,
      ),
      setImmediate(true),
    ]);
    await rm(claim, { recursive: true });
    const owned = await nextCampaign(() => existsSync(claim));
    await clock.until(ready);

    // Assert: client-go's RetryPeriod of 2 s with its JitterFactor of 1.2,
    // so each campaign starts 2 s to 4.4 s after the failure before it.
    const waits = [
      present(failures[1]).at - present(failures[0]).at,
      owned - present(failures[1]).at,
    ];
    assert.deepEqual(
      waits.filter((wait) => wait < 2_000 || wait > 4_400),
      [],
    );
    assert.equal(failures.length, 2);
    assert.ok(stillUnready, 'A failed campaign must not end the host');
    const { warning } = present(failures[0]);
    assert.ok(warning instanceof LeaderSelectorWarning);
    assert.deepEqual(Object.assign({}, warning), {
      name: 'LeaderSelectorWarning',
      code: 'ZUKHRUF_ELECTION_LEADER_SELECTOR_CAMPAIGN_FAILED',
      detail: `election: ${claim}`,
    });
    assert.ok(Error.isError(warning.cause));
    assert.equal(host.created(), 2);
  });

  test('the wait after each failed campaign varies at random, and each lies 2 s to 4.4 s after the failure on its clock', async (t) => {
    // Arrange: the claim cannot open, as above.
    await using folder = await new TemporaryFiles().directory('pool-');
    const claim = join(folder.path, 'echo.claim');
    await mkdir(claim);
    await using clock = new TestClock(t, start);
    // A listener of its own, as above.
    const failures: number[] = [];
    const changes = new Conditions();
    const onWarning = (warning: Error) => {
      if (
        warning instanceof LeaderSelectorWarning &&
        warning.detail === `election: ${claim}`
      ) {
        failures.push(clock.Date.now());
        changes.check();
      }
    };
    process.on('warning', onWarning);
    using listening = new DisposableStack();
    listening.defer(() => {
      process.off('warning', onWarning);
    });
    await using _host = new HeldWorkers().offer(
      clock,
      join(folder.path, 'store.sqlite'),
      echoKind(1),
    );

    // Act: after the first failure the clock runs one timer at a time and
    // stands still while the campaign that a timer started runs its real
    // I/O, so each failure is at the time of the timer that started its
    // campaign, and a gap between two failures is the wait between them.
    await untilAborted(
      changes.when(() => failures.length === 1),
      t.signal,
    );
    await waitFor(
      async () => {
        const failed = failures.length >= 7;
        if (!failed) await clock.next();
        assert.ok(failed, `${failures.length} failed campaigns`);
      },
      { signal: t.signal, interval: CAMPAIGN_IO_MS },
    );
    const gaps = failures.slice(0, 7).flatMap((at, i) => {
      const before = failures[i - 1];
      return before === undefined ? [] : [at - before];
    });

    // Assert: 6 waits, each uniform in 2 s to 4.4 s. A fixed wait, or one
    // with a jitter of a few ms, spreads by 10 ms at most; 6 random waits
    // spread by less than 100 ms with odds of about 6 * (100 / 2400)^5,
    // below 1 in a million.
    assert.equal(gaps.length, 6);
    assert.deepEqual(
      gaps.filter((gap) => gap < 2_000 || gap > 4_400),
      [],
    );
    assert.ok(
      Math.max(...gaps) - Math.min(...gaps) > 100,
      `Waits that do not vary: ${gaps.join(', ')}`,
    );
  });

  void test.each(
    [
      {
        stop: 'its disposal',
        act: (host: ReturnType<HeldWorkers['offer']>) =>
          host.offered[Symbol.asyncDispose](),
        ends: { name: 'AbortError' },
      },
      {
        stop: 'a newer revision',
        act: async (_host: ReturnType<HeldWorkers['offer']>, store: string) => {
          await using newer = new Pool({
            kind: echoKind(2),
            store,
            clock: globalThis,
          });
          await newer.start({ id: 'a' });
        },
        ends: deprecatedFrom(1, 2),
      },
    ],
    ({ stop, act, ends }) =>
      test(`${stop} during the back-off after a failed campaign ends the host with no move of its clock, rejects its ready(), and leaves no timer on its clock`, async (t) => {
        // Arrange: the claim cannot open, as above.
        await using folder = await new TemporaryFiles().directory('pool-');
        const store = join(folder.path, 'store.sqlite');
        const claim = join(folder.path, 'echo.claim');
        await mkdir(claim);
        await using clock = new TestClock(t, start);
        // The selector arms its back-off of at least 2 s on the clock in the
        // same tick as it warns, and the warning reaches a listener a tick
        // later, so the host backs off once the listener hears it. A
        // listener, not a mock of process.emitWarning, which the tests that
        // run beside this one share.
        const backingOff = new Latch();
        const onWarning = (warning: Error) => {
          if (
            warning instanceof LeaderSelectorWarning &&
            warning.detail === `election: ${claim}`
          )
            backingOff.open();
        };
        process.on('warning', onWarning);
        using listening = new DisposableStack();
        listening.defer(() => {
          process.off('warning', onWarning);
        });
        await using host = new HeldWorkers().offer(clock, store, echoKind(1));
        const ready = assert.rejects(host.offered.ready(), ends);
        await untilAborted(backingOff.wait(), t.signal);

        // Act
        await act(host, store);

        // Assert
        await untilAborted(ready, t.signal);
        assert.equal(clock.countTimers(), 0);
      }),
  );
});

describe('PoolWorkers in a folder on a network file system', () => {
  test(
    'a host whose store is in a folder on a network file system ends with NetworkDirectoryError, and never campaigns',
    {
      skip:
        process.platform === 'linux'
          ? false
          : 'Only Linux statfs reports a stable file system type',
    },
    async (t) => {
      // Arrange: statfs reports NFS for the folder, as the kernel does for a mount.
      await using folder = await new TemporaryFiles().directory('pool-');
      const nfs: Statfs = async (...args) => {
        const stats = await realStatfs(...args);
        return String(args[0]).startsWith(folder.path)
          ? Object.assign(stats, { type: 0x6969n })
          : stats;
      };
      const onNetwork = (error: unknown): true => {
        assert.ok(error instanceof NetworkDirectoryError, String(error));
        assert.equal(error.fileSystem, 'NFS');
        return true;
      };

      // Act: nothing but the start.
      await using clock = new TestClock(t, start);
      const host = onStatfs(nfs, () =>
        new HeldWorkers().offer(
          clock,
          join(folder.path, 'store.sqlite'),
          echoKind(1),
        ),
      );

      // Assert: the host ends by itself, and its disposal waits for that end.
      try {
        await assert.rejects(
          untilAborted(host.offered.ready(), t.signal),
          onNetwork,
        );
      } finally {
        await assert.rejects(host[Symbol.asyncDispose](), onNetwork);
      }
      assert.ok(
        !(await readdir(folder.path)).includes('echo.claim'),
        'A host on a network file system must not campaign',
      );
    },
  );

  // The check of the folder comes before the store makes the folder or its
  // file, and before a Pool takes its caller presence beside the store
  // (#6197).
  void test.each(
    [
      {
        host: 'PoolWorkers',
        refused: async (store: string) => {
          const workers = lending(store, {
            size: new Fixed(1),
            startup: new Parallel(),
            eviction: new NoEviction(),
            // A warm worker, so a host that opened its store anyway is ready.
            create: () => {
              const worker = new EchoWorker();
              worker.release();
              return worker;
            },
          });
          try {
            await assert.rejects(workers.ready(), NetworkDirectoryError);
          } finally {
            await assert.rejects(
              workers[Symbol.asyncDispose](),
              NetworkDirectoryError,
            );
          }
        },
      },
      {
        host: 'Pool',
        refused: async (store: string) => {
          await using pool = new Pool({
            kind: echo(),
            store,
            clock: globalThis,
          });
          // A start ends once the job is in the store, with no owner.
          await assert.rejects(pool.start('never'), NetworkDirectoryError);
        },
      },
      {
        host: 'run of a Pool',
        refused: async (store: string) => {
          await using pool = new Pool({
            kind: echo(),
            store,
            clock: globalThis,
          });
          // A run of a standard kind serves its caller pipe and presence.
          await assert.rejects(pool.run('never'), NetworkDirectoryError);
        },
      },
    ],
    ({ host, refused }) =>
      test(
        `a ${host} whose store is in a folder on a network file system leaves no file and no folder there`,
        {
          skip:
            process.platform === 'linux'
              ? false
              : 'Only Linux statfs reports a stable file system type',
        },
        async () => {
          // Arrange: statfs reports NFS for the folder, as the kernel does
          // for a mount. The store's own folder does not exist yet.
          await using folder = await new TemporaryFiles().directory('pool-');
          const nfs: Statfs = async (...args) => {
            const stats = await realStatfs(...args);
            return String(args[0]).startsWith(folder.path)
              ? Object.assign(stats, { type: 0x6969n })
              : stats;
          };

          // Act
          await onStatfs(nfs, () =>
            refused(join(folder.path, 'pool', 'store.sqlite')),
          );

          // Assert
          assert.deepEqual(await readdir(folder.path, { recursive: true }), []);
        },
      ),
  );
});

describe('A Pool opens its store at its first call', () => {
  void test.each(
    [{ policy: 'standard' as const }, { policy: 'exclusive' as const }],
    ({ policy }) =>
      test(`a Pool of a ${policy} kind that is disposed with no call leaves no folder and no file`, async () => {
        // Arrange: the store's own folder does not exist yet.
        await using folder = await new TemporaryFiles().directory('pool-');

        // Act
        const pool = new Pool({
          kind: echoKind(1, { policy }),
          store: join(folder.path, 'pool', 'store.sqlite'),
          clock: globalThis,
        });
        await pool[Symbol.asyncDispose]();

        // Assert
        assert.deepEqual(await readdir(folder.path, { recursive: true }), []);
      }),
  );

  test('the calls of a Pool whose store folder cannot be made reject with one failure, and the next call opens the store', async (t) => {
    // Arrange: a file holds the path of the store's folder.
    await using folder = await new TemporaryFiles().directory('pool-');
    const blocked = join(folder.path, 'pool');
    await writeFile(blocked, '');
    await using pool = new Pool({
      kind: echo(),
      store: join(blocked, 'store.sqlite'),
      clock: globalThis,
    });

    // Act: two calls at once, then a call once the path is free.
    const [start, stats] = await Promise.allSettled([
      pool.start('refused'),
      pool.stats(),
    ]);
    await rm(blocked);
    await pool.start('sent');

    // Assert: both calls got the failure of one open, and the store holds
    // only the job of the call after it. The counts lag up to one pass of
    // the store's monitor.
    assert.equal(start.status, 'rejected');
    assert.equal(stats.status, 'rejected');
    assert.equal(start.reason, stats.reason);
    const reason: unknown = start.reason;
    assert.ok(Error.isError(reason));
    assert.ok('code' in reason);
    assert.equal(reason.code, 'EEXIST', String(reason));
    await waitFor(
      async () =>
        assert.deepEqual(await pool.stats(), { waiting: 1, running: 0 }),
      { signal: t.signal, interval: 10 },
    );
  });
});

describe('A Pool of a standard kind whose caller pipe cannot be served', () => {
  test('answers stats and start, and its run rejects with the failure of the pipe', async () => {
    // Arrange: a file holds the path of the folder of the callers' presences.
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await writeFile(`${store}.callers`, '');
    await using pool = new Pool({ kind: echo(), store, clock: globalThis });

    // Act
    const run = assert.rejects(pool.run('refused'), { code: 'EEXIST' });
    const started = await pool.start('started');
    const counts = await pool.stats();

    // Assert: start sends no caller, so it needs no pipe (ADR 0026).
    assert.equal(typeof started.id, 'string');
    assert.equal(counts.running, 0);
    await run;
  });

  test('serves the pipe at the next run once the cause is gone, and the run gets its output', async () => {
    // Arrange: a file holds the path of the folder of the callers' presences.
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await writeFile(`${store}.callers`, '');
    await using owner = lending(store, {
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new EchoWorker();
        worker.release();
        return worker;
      },
    });
    await using pool = new Pool({ kind: echo(), store, clock: globalThis });
    await owner.ready();
    await assert.rejects(pool.run('refused'), { code: 'EEXIST' });

    // Act
    await rm(`${store}.callers`);
    const output = await pool.run('served');

    // Assert
    assert.equal(output, 'served');
    assert.equal((await listCallerPresences(store)).length, 1);
  });
});

// The Pool that sends the jobs, beside the PoolWorkers that run them.
describe(
  'Pool sends jobs and waits for their outputs',
  { concurrency: true },
  () => {
    test('a run aborted while its job runs kills only its worker at the next touch, and the next job runs on a live worker', async (t) => {
      await using folder = await new TemporaryFiles().directory('pool-');
      const store = join(folder.path, 'store.sqlite');
      class Recording extends EchoWorker {
        readonly ran: string[] = [];
        override run(text: string): Promise<string> {
          this.ran.push(text);
          return super.run(text);
        }
      }
      const created: Recording[] = [];
      await using owner = lending(store, {
        size: new Fixed(2),
        startup: new Parallel(),
        eviction: new NoEviction(),
        create: () => {
          const worker = new Recording();
          worker.release();
          created.push(worker);
          return worker;
        },
      });
      await using pool = new Pool({ kind: echo(), store, clock: globalThis });
      await owner.ready();
      const stop = new AbortController();
      const reason = new Error('Stop this job');
      const hung = pool.run('hang', { signal: stop.signal });
      // Concurrent sends have no order, so 'other' waits until 'hang' runs.
      await waitFor(() => assert.equal(owner.stats.lent, 1), {
        signal: t.signal,
        interval: 5,
      });
      // The other job ends on the other worker while the first one runs.
      assert.equal(await pool.run('other'), 'other');
      assert.deepEqual(owner.stats, {
        starting: 0,
        idle: 1,
        lent: 1,
        waiting: 0,
      });

      stop.abort(reason);
      await assert.rejects(hung, (error) => error === reason);
      // The owner learns of the cancel at its next touch, 5 s on.
      await waitFor(
        () =>
          assert.equal(
            created.filter((worker) => worker.dead).length,
            1,
            'the owner kills the worker of the cancelled job',
          ),
        { signal: t.signal, interval: 50 },
      );
      // Either idle worker may take 'hang'.
      const hanging = created.find((worker) => worker.ran.includes('hang'));
      assert.ok(hanging);
      assert.deepEqual(
        created.filter((worker) => worker.dead),
        [hanging],
        'only the worker that ran the cancelled job is dead',
      );

      assert.equal(await pool.run('next'), 'next');
      const next = created.find((worker) => worker.ran.includes('next'));
      assert.equal(next?.dead, false);
    });

    test('a run aborted before its turn never runs', async (t) => {
      await using folder = await new TemporaryFiles().directory('pool-');
      const store = join(folder.path, 'store.sqlite');
      const first = new Latch();
      const ran: string[] = [];
      class Recording extends EchoWorker {
        override async run(text: string): Promise<string> {
          ran.push(text);
          if (text === 'busy') await first.wait();
          return super.run(text);
        }
      }
      await using owner = lending(store, {
        size: new Fixed(1),
        startup: new Parallel(),
        eviction: new NoEviction(),
        create: () => {
          const worker = new Recording();
          worker.release();
          return worker;
        },
      });
      await using pool = new Pool({ kind: echo(), store, clock: globalThis });
      await owner.ready();
      const busy = pool.run('busy');
      await waitFor(() => assert.deepEqual(ran, ['busy']), {
        signal: t.signal,
        interval: 10,
      });
      const stop = new AbortController();
      const queued = pool.run('queued', { signal: stop.signal });

      stop.abort();
      await assert.rejects(queued, { name: 'AbortError' });
      first.open();
      assert.equal(await busy, 'busy');
      assert.equal(await pool.run('after'), 'after');
      assert.deepEqual(ran, ['busy', 'after']);
    });

    test('a run aborted while its worker warms up leaves the warm-up running for later jobs', async (t) => {
      await using folder = await new TemporaryFiles().directory('pool-');
      const store = join(folder.path, 'store.sqlite');
      const created: EchoWorker[] = [];
      await using owner = lending(store, {
        size: new Fixed(1),
        startup: new LeaderFirst(),
        eviction: new NoEviction(),
        create: () => {
          const worker = new EchoWorker();
          created.push(worker);
          return worker;
        },
      });
      await using pool = new Pool({ kind: echo(), store, clock: globalThis });
      // The owner starts its worker once it owns.
      await waitFor(() => assert.equal(created.length, 1), {
        signal: t.signal,
        interval: 10,
      });
      const stop = new AbortController();
      const waiting = pool.run('never', { signal: stop.signal });

      stop.abort();
      await assert.rejects(waiting, { name: 'AbortError' });
      assert.equal(present(created[0]).dead, false);

      present(created[0]).release();
      await owner.ready();
      assert.equal(await pool.run('later'), 'later');
      assert.equal(created.length, 1);
    });

    test('disposing a Pool ends its waiting runs with DisposedError, cancels their jobs, and refuses later jobs', async (t) => {
      await using folder = await new TemporaryFiles().directory('pool-');
      const store = join(folder.path, 'store.sqlite');
      await using owner = lending(store, {
        size: new Fixed(1),
        startup: new Parallel(),
        eviction: new NoEviction(),
        create: () => {
          const worker = new EchoWorker();
          worker.release();
          return worker;
        },
      });
      const pool = new Pool({ kind: echo(), store, clock: globalThis });
      await using sending = await sender(store);
      await owner.ready();
      const runs = Promise.allSettled(
        ['hang', 'hang', 'hang'].map((text) => pool.run(text)),
      );
      await waitFor(
        async () =>
          assert.equal((await sending.jobs.findJobs(queue)).length, 3),
        { signal: t.signal, interval: 10 },
      );

      await pool[Symbol.asyncDispose]();
      for (const outcome of await runs) {
        assert.equal(outcome.status, 'rejected');
        assert.ok(outcome.reason instanceof DisposedError);
      }
      assert.deepEqual(
        (await sending.jobs.findJobs(queue)).map(({ state }) => state),
        ['cancelled', 'cancelled', 'cancelled'],
      );
      await assert.rejects(pool.run('after'), DisposedError);
    });

    test('a job joins a worker that starts before it starts one in an empty slot', async (t) => {
      await using folder = await new TemporaryFiles().directory('pool-');
      const store = join(folder.path, 'store.sqlite');
      await using clock = new TestClock(t, start);
      const created: EchoWorker[] = [];
      // The worker processes are the test's: their work holds the clock.
      await using _children = await clock.attach({
        idle: () => workersIdle(created),
      });
      await using owner = lendingOn(clock, store, {
        size: new Fixed(2),
        startup: new Parallel(),
        eviction: new IdleTimeout({ after: 30_000 }),
        create: () => {
          const worker = new EchoWorker();
          // The worker that the back-off starts waits for the test.
          if (created.length !== 2) worker.release();
          created.push(worker);
          return worker;
        },
      });
      await using pool = new Pool({ kind: echo(), store, clock });
      await owner.ready();
      // An early exit puts slot 0 in a back-off, after which it starts a worker
      // that warms up while no job has it. The eviction lets the idle worker of
      // slot 1 go, which leaves its slot empty.
      present(created[0]).kill();
      await present(created[0]).exited();
      await clock.tick(1_000);
      await waitFor(() => assert.equal(created.length, 3), {
        signal: t.signal,
        interval: 5,
      });
      await clock.tick(30_000);
      await present(created[1]).exited();
      assert.deepEqual(owner.stats, {
        starting: 1,
        idle: 0,
        lent: 0,
        waiting: 0,
      });

      const job = pool.run('joined');
      try {
        await waitFor(() => assert.equal(owner.stats.waiting, 1), {
          signal: t.signal,
          interval: 10,
        });
        present(created[2]).release();
        assert.equal(await job, 'joined');
        assert.equal(created.length, 3);
      } finally {
        present(created[2]).release();
        await Promise.allSettled([job]);
      }
    });

    test('a Pool whose store is a postgres:// address is refused with a TypeError and opens no file', async () => {
      await using folder = await new TemporaryFiles().directory('pool-');

      assert.throws(
        () =>
          new Pool({
            kind: echo(),
            store: 'postgres://localhost/pool',
            clock: globalThis,
          }),
        TypeError,
      );
      assert.deepEqual(await readdir(folder.path, { recursive: true }), []);
    });

    test("a Pool whose kind's expireInSeconds the store refuses rejects start with the store's failure", async () => {
      await using folder = await new TemporaryFiles().directory('pool-');
      await using pool = new Pool({
        kind: new WorkerKind<string, string>({
          name: 'echo',
          revision: 1,
          policy: 'standard',
          retryLimit: 0,
          expireInSeconds: 14 * 24 * 60 * 60 + 1,
        }),
        store: join(folder.path, 'store.sqlite'),
        clock: globalThis,
      });

      await assert.rejects(
        pool.start('never'),
        /expiration cannot exceed 14 days/,
      );
    });

    test('a job that one Pool starts gives its output to the handle of another Pool on the store', async () => {
      await using folder = await new TemporaryFiles().directory('pool-');
      const store = join(folder.path, 'store.sqlite');
      await using owner = lending(store, {
        size: new Fixed(1),
        startup: new Parallel(),
        eviction: new NoEviction(),
        create: () => {
          const worker = new EchoWorker();
          worker.release();
          return worker;
        },
      });
      await using first = new Pool({ kind: echo(), store, clock: globalThis });
      await using second = new Pool({ kind: echo(), store, clock: globalThis });
      await owner.ready();

      const started = await first.start('shared');
      assert.equal(await second.handle(started.id).result(), 'shared');
      assert.equal(await started.result(), 'shared');
    });

    void test.each(
      [
        {
          failure: 'a RangeError',
          thrown: new RangeError('no line'),
          cause: { class: RangeError, name: 'RangeError', message: 'no line' },
          printed: 'Caused by: RangeError: no line\n',
          notes: [],
        },
        {
          failure: 'an error whose name is not native',
          thrown: Object.assign(new Error('no quota'), { name: 'QuotaError' }),
          cause: { class: Error, name: 'QuotaError', message: 'no quota' },
          printed: 'Caused by: QuotaError: no quota\n',
          notes: [],
        },
        {
          failure: 'an error with a message of 1,000,000 characters',
          thrown: new RangeError('x'.repeat(1_000_000)),
          cause: {
            class: RangeError,
            name: 'RangeError',
            message: 'x'.repeat(1_000_000),
          },
          printed: `Caused by: RangeError: ${'x'.repeat(4_988)}\n`,
          // The cause prints as 1,000,036 characters with its name and its last line, and report keeps 10,000 of them.
          notes: ['... 990036 more characters ...'],
        },
      ],
      ({ failure, thrown, cause, printed, notes }) =>
        test(`when the worker throws ${failure}, the result rejects with a JobFailedError whose message says only which job failed, whose cause has the whole message and no stack, and report prints the cause once`, async () => {
          // Arrange
          await using folder = await new TemporaryFiles().directory('pool-');
          const store = join(folder.path, 'store.sqlite');
          class Failing extends EchoWorker {
            override async run(): Promise<string> {
              throw thrown;
            }
          }
          await using owner = lending(store, {
            size: new Fixed(1),
            startup: new Parallel(),
            eviction: new NoEviction(),
            create: () => {
              const worker = new Failing();
              worker.release();
              return worker;
            },
          });
          await using pool = new Pool({
            kind: echo(),
            store,
            clock: globalThis,
          });
          await owner.ready();
          const job = await pool.start('line');

          // Act
          const error = await job.result().catch((reason: unknown) => reason);
          const reported = report(error);

          // Assert
          assert.ok(error instanceof JobFailedError);
          assert.equal(error.message, `The job ${job.id} failed its last run`);
          assert.ok(error.cause instanceof cause.class);
          assert.equal(error.cause.name, cause.name);
          assert.equal(error.cause.message, cause.message);
          assert.equal(error.cause.stack, undefined);
          assert.ok('stack' in reported);
          assert.equal(reported.stack.split(printed).length, 2);
          assert.deepEqual(
            reported.stack.match(/\.{3} \d+ more characters \.{3}/g) ?? [],
            notes,
          );
        }),
    );

    test('a job that an older release failed, with a name and a message in the store, rejects its result with a JobFailedError whose cause is an error with both', async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('pool-');
      const store = join(folder.path, 'store.sqlite');
      await using pool = new Pool({ kind: echo(), store, clock: globalThis });
      const job = await pool.start('line');
      await using older = await sender(store);
      // What the owner of an earlier release stores of a failure.
      await older.jobs.fail(queue, job.id, {
        name: 'RangeError',
        message: 'no line',
      });

      // Act
      const result = job.result();

      // Assert
      await assert.rejects(result, (error) => {
        assert.ok(error instanceof JobFailedError);
        assert.equal(error.message, `The job ${job.id} failed its last run`);
        assert.deepEqual(error.cause, new RangeError('no line'));
        return true;
      });
    });

    test('the handle of an id that the store does not have rejects its result with JobNotFoundError', async () => {
      await using folder = await new TemporaryFiles().directory('pool-');
      await using pool = new Pool({
        kind: echo(),
        store: join(folder.path, 'store.sqlite'),
        clock: globalThis,
      });

      await assert.rejects(
        pool.handle(randomUUID()).result(),
        JobNotFoundError,
      );
    });

    test('a cancelled job that waits never runs, and its result rejects with JobCancelledError', async () => {
      await using folder = await new TemporaryFiles().directory('pool-');
      const store = join(folder.path, 'store.sqlite');
      await using pool = new Pool({ kind: echo(), store, clock: globalThis });
      // No owner yet, so the job waits in the store.
      const dropped = await pool.start('dropped');

      await dropped.cancel();

      await assert.rejects(dropped.result(), JobCancelledError);
      const ran: string[] = [];
      class Recording extends EchoWorker {
        override run(text: string): Promise<string> {
          ran.push(text);
          return super.run(text);
        }
      }
      await using owner = lending(store, {
        size: new Fixed(1),
        startup: new Parallel(),
        eviction: new NoEviction(),
        create: () => {
          const worker = new Recording();
          worker.release();
          return worker;
        },
      });
      await owner.ready();
      assert.equal(await pool.run('later'), 'later');
      assert.deepEqual(ran, ['later']);
    });

    test('identical inputs of an exclusive kind share one job, and the cancel of one handle is a leave', async () => {
      await using folder = await new TemporaryFiles().directory('pool-');
      const store = join(folder.path, 'store.sqlite');
      const once = () =>
        new WorkerKind<string, string>({
          name: 'once',
          revision: 1,
          policy: 'exclusive',
          retryLimit: 0,
          expireInSeconds: 60,
        });
      const gate = new Latch();
      const ran: string[] = [];
      class Gated extends EchoWorker {
        override async run(text: string): Promise<string> {
          ran.push(text);
          await gate.wait();
          return super.run(text);
        }
      }
      await using owner = new PoolWorkers({
        kind: once(),
        store,
        clock: globalThis,
        size: new Fixed(2),
        startup: new Parallel(),
        eviction: new NoEviction(),
        create: () => {
          const worker = new Gated();
          worker.release();
          return worker;
        },
      });
      await using pool = new Pool({ kind: once(), store, clock: globalThis });
      await owner.ready();

      const left = await pool.start('x');
      const kept = await pool.start('x');
      assert.equal(kept.id, left.id);
      await left.cancel();
      gate.open();

      assert.equal(await kept.result(), 'x');
      assert.equal(await left.result(), 'x');
      assert.deepEqual(ran, ['x']);
    });

    test('stats count the jobs of the kind that wait and that run', async (t) => {
      await using folder = await new TemporaryFiles().directory('pool-');
      const store = join(folder.path, 'store.sqlite');
      const gate = new Latch();
      class Gated extends EchoWorker {
        override async run(text: string): Promise<string> {
          await gate.wait();
          return super.run(text);
        }
      }
      await using owner = lending(store, {
        size: new Fixed(1),
        startup: new Parallel(),
        eviction: new NoEviction(),
        create: () => {
          const worker = new Gated();
          worker.release();
          return worker;
        },
      });
      await using pool = new Pool({ kind: echo(), store, clock: globalThis });
      await owner.ready();
      const handles = await Array.fromAsync(['a', 'b', 'c'], (text) =>
        pool.start(text),
      );
      try {
        // The counts lag up to one pass of the store's monitor, a second.
        await waitFor(
          async () =>
            assert.deepEqual(await pool.stats(), { waiting: 2, running: 1 }),
          { signal: t.signal, interval: 100 },
        );
        gate.open();
        await Promise.all(handles.map((handle) => handle.result()));
        await waitFor(
          async () =>
            assert.deepEqual(await pool.stats(), { waiting: 0, running: 0 }),
          { signal: t.signal, interval: 100 },
        );
      } finally {
        gate.open();
      }
    });

    test('a job runs and its output arrives on a clock that stands still: the wakes carry the news, not the backstops', async (t) => {
      await using folder = await new TemporaryFiles().directory('pool-');
      const store = join(folder.path, 'store.sqlite');
      await using clock = new TestClock(t, start);
      await using owner = lendingOn(clock, store, {
        size: new Fixed(1),
        startup: new Parallel(),
        eviction: new NoEviction(),
        create: () => {
          const worker = new EchoWorker();
          worker.release();
          return worker;
        },
      });
      await using pool = new Pool({ kind: echo(), store, clock });
      await owner.ready();
      const began = clock.Date.now();

      assert.equal(await pool.run('woken'), 'woken');
      assert.equal(clock.Date.now(), began);
    });

    test('a job that a Pool starts runs on a clock that stands still before any caller waits for its output', async (t) => {
      await using folder = await new TemporaryFiles().directory('pool-');
      const store = join(folder.path, 'store.sqlite');
      await using clock = new TestClock(t, start);
      await using owner = lendingOn(clock, store, {
        size: new Fixed(1),
        startup: new Parallel(),
        eviction: new NoEviction(),
        create: () => {
          const worker = new EchoWorker();
          worker.release();
          return worker;
        },
      });
      await using pool = new Pool({ kind: echo(), store, clock });
      await using reading = await sender(store, clock);
      await owner.ready();

      const started = await pool.start('early');

      // No result waits, so only the wake of the start tells the owner.
      await waitFor(
        async () => {
          const [job] = await reading.jobs.findJobs(queue, { id: started.id });
          assert.equal(job?.state, 'completed');
        },
        { signal: t.signal, interval: 10 },
      );
      assert.equal(await started.result(), 'early');
    });

    test('a job that a Pool starts while the owner reads the store starts on a free worker, on a clock that stands still', async (t) => {
      // The owner's first fetch that finds a job gives it back only when the
      // test lets it, as a store on a slow disk does.
      const reading = new Latch();
      const answer = new Latch();
      let holding = true;
      // Opens when the owner reads the revisions of the kind, after the test
      // told it of a newer one.
      const heardNewer = new Latch();
      let toldNewer = false;
      const fakes: QueueFakes = {
        async getQueues(
          this: SqliteJobQueueThread,
          ...args: Parameters<SqliteJobQueueThread['getQueues']>
        ) {
          if (toldNewer) heardNewer.open();
          return onRealQueue(() => this.getQueues(...args));
        },
        async fetch(
          this: SqliteJobQueueThread,
          ...args: Parameters<SqliteJobQueueThread['fetch']>
        ) {
          const jobs = await onRealQueue(() => this.fetch(...args));
          if (holding && jobs.length > 0) {
            holding = false;
            reading.open();
            await answer.wait();
          }
          return jobs;
        },
      };
      // The owner's fetch loop starts in the scope, so its fetches reach the
      // fake.
      await onQueue(fakes, async () => {
        await using folder = await new TemporaryFiles().directory('pool-');
        const store = join(folder.path, 'store.sqlite');
        await using clock = new TestClock(t, start);
        // Hears the news of the start of the owner, of a and of b.
        await using news = new NotificationsThread({
          path: store,
          clock: globalThis,
        });
        const toldOfB = new Latch();
        let told = 0;
        news.on('notification', () => {
          if (++told === 3) toldOfB.open();
        });
        await news.listen(newJobs);
        const held = new Latch();
        const ran: string[] = [];
        class Holding extends EchoWorker {
          override async run(text: string): Promise<string> {
            ran.push(text);
            if (text === 'a') await held.wait();
            return super.run(text);
          }
        }
        await using owner = lendingOn(clock, store, {
          size: new Fixed(2),
          startup: new Parallel(),
          eviction: new NoEviction(),
          create: () => {
            const worker = new Holding();
            worker.release();
            return worker;
          },
        });
        await using pool = new Pool({ kind: echo(), store, clock });
        await owner.ready();
        try {
          await pool.start('a');
          await untilAborted(reading.wait(), t.signal);

          // The news of b reaches the owner while its fetch of a is out. News
          // comes in the order of its commits, so the owner heard of b once it
          // hears of a newer revision after it, on which it reads the queues.
          await pool.start('b');
          await untilAborted(toldOfB.wait(), t.signal);
          toldNewer = true;
          await news.notify(newJobs, '2');
          await untilAborted(heardNewer.wait(), t.signal);
          answer.open();

          await waitFor(() => assert.deepEqual(ran, ['a', 'b']), {
            signal: t.signal,
            interval: 10,
          });
        } finally {
          answer.open();
          held.open();
        }
      });
    });

    test('a result that reads its job before the output still gets the output told during its read, on a clock that stands still', async (t) => {
      await using folder = await new TemporaryFiles().directory('pool-');
      const store = join(folder.path, 'store.sqlite');
      await using clock = new TestClock(t, start);
      const gate = new Latch();
      class Gated extends EchoWorker {
        override async run(text: string): Promise<string> {
          await gate.wait();
          return super.run(text);
        }
      }
      await using owner = lendingOn(clock, store, {
        size: new Fixed(1),
        startup: new Parallel(),
        eviction: new NoEviction(),
        create: () => {
          const worker = new Gated();
          worker.release();
          return worker;
        },
      });
      await using pool = new Pool({ kind: echo(), store, clock });
      await owner.ready();
      const started = await pool.start('told');
      await waitFor(() => assert.equal(owner.stats.lent, 1), {
        signal: t.signal,
        interval: 10,
      });
      // The result's first read of the job gives the job back only when the
      // test lets it, as a store on a slow disk does.
      const reading = new Latch();
      const answer = new Latch();
      let holding = true;
      // Opens when another result of the Pool has read the running job.
      const readAgain = new Latch();
      const fakes: QueueFakes = {
        async findJobs(
          this: SqliteJobQueueThread,
          ...args: Parameters<SqliteJobQueueThread['findJobs']>
        ) {
          const jobs = await onRealQueue(() => this.findJobs(...args));
          if (args[1]?.id !== started.id) return jobs;
          if (holding) {
            holding = false;
            reading.open();
            await answer.wait();
          } else readAgain.open();
          return jobs;
        },
      };
      try {
        const output = onQueue(fakes, () => started.result());
        await untilAborted(reading.wait(), t.signal);

        // The output is told while the result's read of the running job is
        // out. Another result of the Pool has read the running job too, and on
        // a clock that stands still only the told output ends it.
        const other = onQueue(fakes, () => started.result());
        await untilAborted(readAgain.wait(), t.signal);
        gate.open();
        assert.equal(await untilAborted(other, t.signal), 'told');
        answer.open();

        assert.equal(await output, 'told');
      } finally {
        answer.open();
        gate.open();
      }
    });

    test('a Pool tells the owners of its waiting job again, so an owner that missed the wake runs it', async (t) => {
      await using folder = await new TemporaryFiles().directory('pool-');
      const store = join(folder.path, 'store.sqlite');
      // The owner's clock stands still, so its own backstop never reads the
      // store.
      await using clock = new TestClock(t, start);
      await using owner = lendingOn(clock, store, {
        size: new Fixed(1),
        startup: new Parallel(),
        eviction: new NoEviction(),
        create: () => {
          const worker = new EchoWorker();
          worker.release();
          return worker;
        },
      });
      await owner.ready();
      // The job reaches the store with no wake, as when its sender ends
      // between the send and the notify.
      await using sending = await sender(store, clock);
      const id = present(await sending.jobs.send(queue, { input: 'missed' }));
      // The Pool's timers are real, so it tells the owners again. Its date
      // stands still with the owner's: by a later date, its store would find
      // the heartbeat of the running job late, and fail the job.
      const running: WallClock = {
        Date: { now: () => start },
        performance,
        setTimeout: globalThis.setTimeout,
        clearTimeout,
      };
      await using pool = new Pool({ kind: echo(), store, clock: running });

      assert.equal(await pool.handle(id).result(), 'missed');
    });
  },
);

// #4984: node:sqlite is synchronous. Before the store's threads (ADR 0028), a
// send that waited for the write lock of another connection (open.ts
// busy_timeout) stopped every timer of the host until the lock freed, and the
// host could not commit the other connection meanwhile.
//
// The host is a process of its own (#7895): the other tests of this file share
// the test's main thread, and their own work made a timer 627 ms late on a
// loaded runner. A control thread in the host measures its timers' lateness
// beside the main thread: a starved computer delays both, and a block of the
// main thread only the main thread. The host builds a Pool of the "echo" kind
// on the store of argv[1], runs once, holds the write lock on a connection of
// its main thread, runs again, frees the lock from a 2 s timer, and reports
// one JSON line.
const lockWaitHost = `
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { Pool, WorkerKind } from ${JSON.stringify(new URL('./index.ts', import.meta.url).href)};

const [store] = process.argv.slice(1);
await using pool = new Pool({
  kind: new WorkerKind({ name: 'echo', revision: 1, policy: 'standard', retryLimit: 0, expireInSeconds: 60 }),
  store,
  clock: globalThis,
});
await pool.run('warm');

// [0]: 1 while the lock is held; [1]: the control thread's worst lateness.
const shared = new Int32Array(new SharedArrayBuffer(8));
const lateness = [
  "const { workerData: shared } = require('node:worker_threads');",
  'let latest = performance.now();',
  'setInterval(() => {',
  '  const now = performance.now();',
  '  if (Atomics.load(shared, 0) === 1) Atomics.store(shared, 1, Math.max(Atomics.load(shared, 1), Math.round(now - latest - 50)));',
  '  latest = now;',
  '}, 50);',
].join('\\n');
const control = new Worker(lateness, { eval: true, workerData: shared });
await new Promise((resolve) => control.once('online', resolve));
let mainLateness = 0;
let latest = performance.now();
const ticks = setInterval(() => {
  const now = performance.now();
  if (Atomics.load(shared, 0) === 1) mainLateness = Math.max(mainLateness, now - latest - 50);
  latest = now;
}, 50);

const holder = new DatabaseSync(store, { timeout: 5000 });
holder.exec('BEGIN IMMEDIATE');
Atomics.store(shared, 0, 1);
let ended = false;
const outcome = pool.run('held').then(
  (output) => ({ output }),
  (error) => ({ error: String(error) }),
);
void outcome.then(() => { ended = true; });
await setTimeout(2000);
const waitedForTheLock = !ended;
holder.exec('COMMIT');
Atomics.store(shared, 0, 0);
const result = await outcome;
clearInterval(ticks);
await control.terminate();
holder.close();
process.stdout.write(JSON.stringify({
  waitedForTheLock,
  result,
  mainLateness: Math.round(mainLateness),
  controlLateness: Atomics.load(shared, 1),
}) + '\\n');
`;

describe('A Pool host while another connection holds the write lock of the store', () => {
  test("runs the host's timers on time while a run's send waits for the lock, so a timer of the host frees the lock and the run ends with its output", async (t) => {
    // Arrange: an owner of one worker in the test, so the host's runs end.
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await using owner = lending(store, {
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new EchoWorker();
        worker.release();
        return worker;
      },
    });
    await owner.ready();

    // Act: the host's send waits for the lock, which a 2 s timer of the host
    // frees within the 5 s busy_timeout of open.ts.
    await using host = await new Command(
      process.execPath,
      ['--no-warnings', '--eval', lockWaitHost, store],
      { name: 'lock wait host', env: process.env, clock: globalThis },
    ).start({ stderr: 'inherit' });
    const [line] = await untilAborted(Array.fromAsync(host.lines()), t.signal);
    const report: unknown = JSON.parse(present(line));
    assert.ok(
      isLockWaitReport(report),
      'the lock wait host printed its report',
    );
    t.diagnostic(
      `timer lateness while the lock was held: main ${report.mainLateness} ms, control ${report.controlLateness} ms`,
    );

    // Assert: a block of the main thread makes its timers late by the block,
    // which a 1 s synchronous wait for the lock makes about 1000 ms. With no
    // block, the main thread ran at most 2 ms later than the control thread
    // in 12 runs on 4 CPUs, idle and with 32 busy loops (#7895), so a gap of
    // 500 ms leaves the scheduler 250 times that.
    assert.equal(
      report.waitedForTheLock,
      true,
      'the run ended before the lock freed',
    );
    assert.deepEqual(report.result, { output: 'held' });
    assert.ok(
      report.mainLateness - report.controlLateness < 500,
      `The host's main thread ran a 50 ms timer ${report.mainLateness} ms late, its control thread ${report.controlLateness} ms`,
    );
  });
});

// A disposal that comes while the store has not answered a call of the Pool.
describe('Pool disposed while the store has not answered', () => {
  test('disposing a Pool while the store has not answered the sends of its runs cancels their jobs, and the runs end with DisposedError', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    const pool = new Pool({ kind: echo(), store, clock: globalThis });
    await using sending = await sender(store);
    const inputs: string[] = [randomUUID(), randomUUID()];
    // The send of each run has the job in the store, and gives its id back
    // only when the test lets it, as a store on a slow disk does.
    let held = 0;
    const sent = new Latch();
    const answer = new Latch();
    const fakes: QueueFakes = {
      async send(
        this: SqliteJobQueueThread,
        ...args: Parameters<SqliteJobQueueThread['send']>
      ) {
        const id = await onRealQueue(() => this.send(...args));
        const [, data] = args;
        if (
          typeof data === 'object' &&
          data !== null &&
          'input' in data &&
          inputs.includes(String(data.input))
        ) {
          if (++held === inputs.length) sent.open();
          await answer.wait();
        }
        return id;
      },
    };
    try {
      await onQueue(fakes, async () => {
        const ended = Promise.all(
          inputs.map((input) => assert.rejects(pool.run(input), DisposedError)),
        );
        await untilAborted(sent.wait(), t.signal);

        const disposed = pool[Symbol.asyncDispose]();
        answer.open();
        await disposed;

        await ended;
        assert.deepEqual(
          (await sending.jobs.findJobs(queue)).map(({ state }) => state),
          ['cancelled', 'cancelled'],
        );
      });
    } finally {
      answer.open();
      await pool[Symbol.asyncDispose]();
    }
  });

  test('disposing a Pool while the send of a run fails ends the disposal, and the run rejects with the failure of the send', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    const pool = new Pool({ kind: echo(), store, clock: globalThis });
    await using sending = await sender(store);
    const input = randomUUID();
    const failure = new Error('disk I/O error');
    // The send of the run fails only when the test lets it, as a store on a
    // failing disk does.
    const sent = new Latch();
    const answer = new Latch();
    const fakes: QueueFakes = {
      async send(
        this: SqliteJobQueueThread,
        ...args: Parameters<SqliteJobQueueThread['send']>
      ) {
        const [, data] = args;
        if (
          typeof data === 'object' &&
          data !== null &&
          'input' in data &&
          data.input === input
        ) {
          sent.open();
          await answer.wait();
          throw failure;
        }
        return onRealQueue(() => this.send(...args));
      },
    };
    try {
      await onQueue(fakes, async () => {
        const ended = assert.rejects(pool.run(input), failure);
        await untilAborted(sent.wait(), t.signal);

        const disposed = pool[Symbol.asyncDispose]();
        answer.open();
        await disposed;

        await ended;
        assert.deepEqual(await sending.jobs.findJobs(queue), []);
      });
    } finally {
      answer.open();
      await pool[Symbol.asyncDispose]();
    }
  });

  test('disposing a Pool while the store has not answered the send of a start rejects the start with DisposedError, and its job stays in the store', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    const pool = new Pool({ kind: echo(), store, clock: globalThis });
    await using sending = await sender(store);
    const input = randomUUID();
    const { held, answer, fakes } = holdAnswers('send', ([, data]) =>
      isDeepStrictEqual(data, { input }),
    );
    try {
      await onQueue(fakes, async () => {
        const ended = assert.rejects(pool.start(input), DisposedError);
        await untilAborted(held.wait(), t.signal);

        const disposed = pool[Symbol.asyncDispose]();
        answer.open();
        await disposed;

        await ended;
        assert.deepEqual(
          (await sending.jobs.findJobs(queue)).map(({ state }) => state),
          ['created'],
        );
        await assert.rejects(pool.start('late'), DisposedError);
      });
    } finally {
      answer.open();
      await pool[Symbol.asyncDispose]();
    }
  });

  test('disposing a Pool keeps its store open while the send of a start is out, so a start that shares a job rejects with DisposedError, not with the error of a closed store, and the shared job stays', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    const pool = new Pool({
      kind: echoKind(1, { policy: 'exclusive' }),
      store,
      clock: globalThis,
    });
    await using sending = await sender(store);
    const input = { id: randomUUID() };
    const first = await pool.start(input);
    // The second send meets the job of the key.
    const { held, answer, stopped, stops, fakes } = holdAnswers(
      'send',
      ([, data]) => isDeepStrictEqual(data, { input }),
    );
    try {
      await onQueue(fakes, async () => {
        const ended = assert.rejects(pool.start(input), DisposedError);
        await untilAborted(held.wait(), t.signal);

        const disposed = pool[Symbol.asyncDispose]();
        await anotherPoolCloses();
        assert.equal(stops(), 0, 'The store must stay open');
        answer.open();
        await disposed;
        await untilAborted(stopped.wait(), t.signal);

        await ended;
        assert.deepEqual(
          (await sending.jobs.findJobs(queue)).map(({ id, state }) => ({
            id,
            state,
          })),
          [{ id: first.id, state: 'created' }],
        );
      });
    } finally {
      answer.open();
      await pool[Symbol.asyncDispose]();
    }
  });

  test('disposing a Pool while a start reads the revisions in the store rejects the start with DisposedError, and sends no job', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    const kind = new WorkerKind<string, string>({
      name: 'revisions',
      revision: 1,
      policy: 'standard',
      retryLimit: 0,
      expireInSeconds: 60,
    });
    const pool = new Pool({ kind, store, clock: globalThis });
    await using sending = await sender(store);
    // The read of the revisions of the kind.
    const { held, answer, fakes } = holdAnswers(
      'getQueues',
      ([, options]) =>
        typeof options === 'object' &&
        options !== null &&
        'after' in options &&
        String(options.after).startsWith(`${kind.name}.`),
    );
    try {
      await onQueue(fakes, async () => {
        const ended = assert.rejects(pool.start('late'), DisposedError);
        await untilAborted(held.wait(), t.signal);

        const disposed = pool[Symbol.asyncDispose]();
        answer.open();
        await disposed;

        await ended;
        assert.deepEqual(await sending.jobs.findJobs(kind.queue), []);
      });
    } finally {
      answer.open();
      await pool[Symbol.asyncDispose]();
    }
  });

  test('disposing a Pool keeps its store open while the read of a result is out, and the result rejects with DisposedError, not with the output that the read found', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await using owner = lending(store, {
      size: new Fixed(1),
      startup: new Parallel(),
      eviction: new NoEviction(),
      create: () => {
        const worker = new EchoWorker();
        worker.release();
        return worker;
      },
    });
    const pool = new Pool({ kind: echo(), store, clock: globalThis });
    await owner.ready();
    const handle = await pool.start('done');
    assert.equal(await handle.result(), 'done');
    const { held, answer, stopped, stops, fakes } = holdAnswers(
      'findJobs',
      ([, options]) =>
        typeof options === 'object' &&
        options !== null &&
        'id' in options &&
        options.id === handle.id,
    );
    try {
      await onQueue(fakes, async () => {
        const ended = assert.rejects(handle.result(), DisposedError);
        await untilAborted(held.wait(), t.signal);

        const disposed = pool[Symbol.asyncDispose]();
        await anotherPoolCloses();
        assert.equal(stops(), 0, 'The store must stay open');
        answer.open();
        await disposed;
        await untilAborted(stopped.wait(), t.signal);

        await ended;
        await assert.rejects(handle.result(), DisposedError);
      });
    } finally {
      answer.open();
      await pool[Symbol.asyncDispose]();
    }
  });

  test('disposing a Pool keeps its store open while a cancel is out, and the cancel rejects with DisposedError', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    const pool = new Pool({ kind: echo(), store, clock: globalThis });
    const handle = await pool.start('cancelled');
    const { held, answer, stopped, stops, fakes } = holdAnswers(
      'cancel',
      ([, id]) => id === handle.id,
    );
    try {
      await onQueue(fakes, async () => {
        const ended = assert.rejects(handle.cancel(), DisposedError);
        await untilAborted(held.wait(), t.signal);

        const disposed = pool[Symbol.asyncDispose]();
        await anotherPoolCloses();
        assert.equal(stops(), 0, 'The store must stay open');
        answer.open();
        await disposed;
        await untilAborted(stopped.wait(), t.signal);

        await ended;
        await assert.rejects(handle.cancel(), DisposedError);
      });
    } finally {
      answer.open();
      await pool[Symbol.asyncDispose]();
    }
  });

  test('disposing a Pool keeps its store open while a read of its stats is out, and the stats reject with DisposedError, not with the counts of a closed store', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    const pool = new Pool({ kind: echo(), store, clock: globalThis });
    const { held, answer, stopped, stops, fakes } = holdAnswers(
      'getQueueStats',
      ([name]) => name === queue,
    );
    try {
      await onQueue(fakes, async () => {
        const ended = assert.rejects(pool.stats(), DisposedError);
        await untilAborted(held.wait(), t.signal);

        const disposed = pool[Symbol.asyncDispose]();
        await anotherPoolCloses();
        assert.equal(stops(), 0, 'The store must stay open');
        answer.open();
        await disposed;
        await untilAborted(stopped.wait(), t.signal);

        await ended;
        await assert.rejects(pool.stats(), DisposedError);
      });
    } finally {
      answer.open();
      await pool[Symbol.asyncDispose]();
    }
  });
});

/**
 * Holds each answer of the store's queue to a call of `method` that `holds`
 * picks, in the onQueue scope of `fakes`: the call runs in the store, and its
 * answer comes back only once `answer` opens, as from a store on a slow disk.
 * `held` opens at the first held answer, and `stopped` at the stop of a queue
 * whose answer it held, which is the close of the pool's store. `stops` counts
 * those stops from their begin.
 */
function holdAnswers(
  method: 'send' | 'getQueues' | 'findJobs' | 'cancel' | 'getQueueStats',
  holds: (args: unknown[]) => boolean,
) {
  const held = new Latch();
  const answer = new Latch();
  const stopped = new Latch();
  const queues = new WeakSet<SqliteJobQueueThread>();
  let stops = 0;
  const fakes: QueueFakes = {
    async stop(
      this: SqliteJobQueueThread,
      ...args: Parameters<SqliteJobQueueThread['stop']>
    ) {
      if (queues.has(this)) stops++;
      await onRealQueue(() => this.stop(...args));
      if (queues.has(this)) stopped.open();
    },
  };
  fakes[method] = async function (
    this: SqliteJobQueueThread,
    ...args: unknown[]
  ) {
    const answered: unknown = await onRealQueue((): unknown =>
      Reflect.apply(readMethod(this, method), this, args),
    );
    if (holds(args)) {
      queues.add(this);
      held.open();
      await answer.wait();
    }
    return answered;
  };
  return { held, answer, stopped, stops: () => stops, fakes };
}

/**
 * Another pool, over a store of its own, starts a job, is disposed and closes
 * its store. A disposal that began before has had the time for the same steps.
 */
async function anotherPoolCloses(): Promise<void> {
  await using folder = await new TemporaryFiles().directory('pool-');
  await using pool = new Pool({
    kind: echo(),
    store: join(folder.path, 'store.sqlite'),
    clock: globalThis,
  });
  await pool.start(randomUUID());
}

// A caller whose program is gone cancels its jobs (ADR 0021). The owner runs
// in the test process with HeldWorkers, on the real clock, since each caller
// is another program, a Host with settings.call.
describe(
  'Pool and a caller whose program is gone',
  { concurrency: true },
  () => {
    const heldOwner = (
      store: string,
      workers: HeldWorkers,
      policy: 'standard' | 'exclusive',
    ) =>
      new PoolWorkers({
        kind: new WorkerKind<{ id: string }, { id: string }>({
          name: 'echo',
          revision: 1,
          policy,
          retryLimit: 0,
          expireInSeconds: 60,
        }),
        store,
        clock: globalThis,
        create: workers.create,
        size: new Fixed(1),
        startup: new Parallel(),
        eviction: new NoEviction(),
      });

    test('a standard job whose caller program dies while the job runs loses its worker at once, and the store cancels it', async (t) => {
      await using folder = await new TemporaryFiles().directory('pool-');
      const store = join(folder.path, 'store.sqlite');
      const workers = new HeldWorkers();
      const owner = heldOwner(store, workers, 'standard');
      try {
        await owner.ready();
        await using caller = await startHost(store, {
          workers: 0,
          retryLimit: 0,
          call: { id: 'gone' },
        });
        await untilRunning(t, workers, 'gone');

        caller.process.signal('SIGKILL');
        await caller.process.ended;

        await waitFor(() => assert.equal(workers.killed('gone'), true), {
          signal: t.signal,
          interval: 5,
        });
        await using sending = await sender(store);
        await waitFor(
          async () => {
            const [job] = await sending.jobs.findJobs(queue);
            assert.equal(job?.state, 'cancelled');
          },
          { signal: t.signal, interval: 10 },
        );
      } finally {
        workers.answerAll();
        await owner[Symbol.asyncDispose]();
      }
    });

    test('a standard run whose caller program is gone before the owner starts its job never runs', async (t) => {
      await using folder = await new TemporaryFiles().directory('pool-');
      const store = join(folder.path, 'store.sqlite');
      const workers = new HeldWorkers();
      const owner = heldOwner(store, workers, 'standard');
      try {
        await owner.ready();
        await using pool = new Pool({
          kind: new WorkerKind<{ id: string }, { id: string }>({
            name: 'echo',
            revision: 1,
            policy: 'standard',
            retryLimit: 0,
            expireInSeconds: 60,
          }),
          store,
          clock: globalThis,
        });
        await using sending = await sender(store);
        const busy = await pool.start({ id: 'busy' });
        await untilRunning(t, workers, 'busy');
        await using caller = await startHost(store, {
          workers: 0,
          retryLimit: 0,
          call: { id: 'late' },
        });
        // The job of the run waits in the store while the only worker is busy.
        await waitFor(
          async () =>
            assert.equal((await sending.jobs.findJobs(queue)).length, 2),
          { signal: t.signal, interval: 10 },
        );

        caller.process.signal('SIGKILL');
        await caller.process.ended;
        workers.answer('busy');

        assert.deepEqual(await busy.result(), { id: 'busy' });
        await waitFor(
          async () =>
            assert.deepEqual(
              (await sending.jobs.findJobs(queue))
                .map(({ state }) => state)
                .toSorted(),
              ['cancelled', 'completed'],
            ),
          { signal: t.signal, interval: 10 },
        );
        assert.equal(workers.running('late'), false);
      } finally {
        workers.answerAll();
        await owner[Symbol.asyncDispose]();
      }
    });

    test('an exclusive job whose caller program dies runs to its end, as the caller only left a job that others may share', async (t) => {
      await using folder = await new TemporaryFiles().directory('pool-');
      const store = join(folder.path, 'store.sqlite');
      const workers = new HeldWorkers();
      const owner = heldOwner(store, workers, 'exclusive');
      try {
        await owner.ready();
        await using caller = await startHost(store, {
          workers: 0,
          retryLimit: 0,
          policy: 'exclusive',
          call: { id: 'shared' },
        });
        await untilRunning(t, workers, 'shared');

        caller.process.signal('SIGKILL');
        await caller.process.ended;
        workers.answer('shared');

        await using sending = await sender(store);
        await waitFor(
          async () => {
            const [job] = await sending.jobs.findJobs(queue);
            assert.equal(job?.state, 'completed');
          },
          { signal: t.signal, interval: 10 },
        );
        assert.equal(workers.killed('shared'), false);
      } finally {
        workers.answerAll();
        await owner[Symbol.asyncDispose]();
      }
    });

    test("disposing a Pool while its run's job runs kills that job's worker at once, on a clock that stands still", async (t) => {
      await using folder = await new TemporaryFiles().directory('pool-');
      const store = join(folder.path, 'store.sqlite');
      await using clock = new TestClock(t, start);
      class Running extends EchoWorker {
        readonly running = new Latch();
        override run(text: string): Promise<string> {
          this.running.open();
          return super.run(text);
        }
      }
      const created: Running[] = [];
      await using owner = lendingOn(clock, store, {
        size: new Fixed(1),
        startup: new Parallel(),
        eviction: new NoEviction(),
        create: () => {
          const worker = new Running();
          worker.release();
          created.push(worker);
          return worker;
        },
      });
      const pool = new Pool({ kind: echo(), store, clock });
      await owner.ready();
      // The disposal rejects the run with DisposedError.
      const run = Promise.allSettled([pool.run('hang')]);
      try {
        // A disposal before the worker runs the job only cancels the job
        // (ADR 0021), so the test waits for the run on the worker.
        await untilAborted(present(created[0]).running.wait(), t.signal);

        // No touch comes on this clock, so only the closed connection to the
        // caller tells the owner.
        await pool[Symbol.asyncDispose]();

        await waitFor(() => assert.equal(present(created[0]).dead, true), {
          signal: t.signal,
          interval: 5,
        });
      } finally {
        await run;
      }
    });

    test('a job that start sent runs to its end after the program that started it dies', async (t) => {
      await using folder = await new TemporaryFiles().directory('pool-');
      const store = join(folder.path, 'store.sqlite');
      const workers = new HeldWorkers();
      const owner = heldOwner(store, workers, 'standard');
      try {
        await owner.ready();
        await using starter = await startHost(store, {
          workers: 0,
          retryLimit: 0,
          call: { id: 'started' },
          start: true,
        });
        await untilRunning(t, workers, 'started');

        starter.process.signal('SIGKILL');
        await starter.process.ended;
        workers.answer('started');

        await using sending = await sender(store);
        await waitFor(
          async () => {
            const [job] = await sending.jobs.findJobs(queue);
            assert.equal(job?.state, 'completed');
          },
          { signal: t.signal, interval: 10 },
        );
        assert.equal(workers.killed('started'), false);
      } finally {
        workers.answerAll();
        await owner[Symbol.asyncDispose]();
      }
    });

    test(
      'a standard run whose caller program lives with a full listen queue is not cancelled: its job runs, and its output reaches the store',
      {
        skip:
          process.platform !== 'darwin' &&
          'only macOS refuses a connect to a live server whose listen queue is full, with the ECONNREFUSED of a dead server; Linux gives EAGAIN',
      },
      async (t) => {
        await using folder = await new TemporaryFiles().directory('pool-');
        const store = join(folder.path, 'store.sqlite');
        await using caller = await startHost(store, {
          workers: 0,
          retryLimit: 0,
          call: { id: 'busy' },
        });
        await caller.report((report) => 'called' in report, {
          signal: t.signal,
        });
        await using sending = await sender(store);
        // The caller reports before its run has sent the job.
        const sent = await waitFor(
          async () => {
            const [job] = await sending.jobs.findJobs(queue);
            assert.ok(job);
            return job;
          },
          { signal: t.signal, interval: 10 },
        );
        const address = callerAddress(sent.data);
        caller.send('block');
        await caller.report((report) => 'blocking' in report, {
          signal: t.signal,
        });
        // The connects that fill the listen queue of the busy caller, as a
        // flood of owners' connects does: platform setup that no operation
        // exposes.
        const queued: Socket[] = [];
        const workers = new HeldWorkers();
        // The caller runs on the real clock, so the clock of the owner starts at
        // the time of its job.
        await using clock = new TestClock(t, sent.createdOn.getTime());
        const owner = workers.offer(clock, store, echoKind(1));
        try {
          for (;;) {
            try {
              queued.push(await new PipeAddress(address).connect());
            } catch (error) {
              if (error instanceof NoServerError) break;
              throw error;
            }
          }
          await owner.offered.ready();

          const state = await waitFor(
            async () => {
              const [job] = await sending.jobs.findJobs(queue);
              assert.ok(workers.running('busy') || job?.state === 'cancelled');
              return job?.state;
            },
            { signal: t.signal, interval: 10 },
          );
          assert.equal(state, 'active');
          // The owner reads the presence at each touch, every 5 s: the caller
          // still lives, busy, so the job keeps its worker.
          await untilRunning(t, workers, 'busy');
          await clock.tick(TOUCH_INTERVAL_MS);
          const [held] = await sending.jobs.findJobs(queue);
          assert.equal(held?.state, 'active');
          assert.equal(workers.killed('busy'), false);
          workers.answer('busy');
          await using pool = new Pool({
            kind: echoKind(1),
            store,
            clock: globalThis,
          });
          assert.deepEqual(
            await untilAborted(pool.handle(sent.id).result(), t.signal),
            { id: 'busy' },
          );
        } finally {
          for (const socket of queued) socket.destroy();
          workers.answerAll();
          await owner[Symbol.asyncDispose]();
        }
      },
    );

    test(
      'a standard run whose caller program refused the connect with a full listen queue and then dies loses its worker at the next touch, and the store cancels it',
      {
        skip:
          process.platform !== 'darwin' &&
          'only macOS refuses a connect to a live server whose listen queue is full, with the ECONNREFUSED of a dead server; Linux gives EAGAIN',
      },
      async (t) => {
        await using folder = await new TemporaryFiles().directory('pool-');
        const store = join(folder.path, 'store.sqlite');
        await using caller = await startHost(store, {
          workers: 0,
          retryLimit: 0,
          call: { id: 'stopped' },
        });
        await using sending = await sender(store);
        // The caller reports before its run has sent the job.
        const sent = await waitFor(
          async () => {
            const [job] = await sending.jobs.findJobs(queue);
            assert.ok(job);
            return job;
          },
          { signal: t.signal, interval: 10 },
        );
        const address = callerAddress(sent.data);
        caller.send('block');
        await caller.report((report) => 'blocking' in report, {
          signal: t.signal,
        });
        // The connects that fill the listen queue of the busy caller:
        // platform setup that no operation exposes.
        const queued: Socket[] = [];
        const workers = new HeldWorkers();
        const owner = heldOwner(store, workers, 'standard');
        try {
          for (;;) {
            try {
              queued.push(await new PipeAddress(address).connect());
            } catch (error) {
              if (error instanceof NoServerError) break;
              throw error;
            }
          }
          await owner.ready();
          await untilRunning(t, workers, 'stopped');

          caller.process.signal('SIGKILL');
          await caller.process.ended;

          // The owner reads the presence at its next touch, 5 s on.
          await waitFor(
            async () => {
              assert.equal(workers.killed('stopped'), true);
              const [job] = await sending.jobs.findJobs(queue);
              assert.equal(job?.state, 'cancelled');
            },
            { signal: t.signal, interval: 20 },
          );
          assert.deepEqual(await listCallerPresences(store), []);
        } finally {
          for (const socket of queued) socket.destroy();
          workers.answerAll();
          await owner[Symbol.asyncDispose]();
        }
      },
    );

    test('a Pool of a standard kind holds a presence file beside the store while it lives, and its disposal removes it; a Pool of an exclusive kind holds none', async (t) => {
      await using folder = await new TemporaryFiles().directory('pool-');
      const store = join(folder.path, 'store.sqlite');
      {
        await using exclusive = new Pool({
          kind: echoKind(1, { policy: 'exclusive' }),
          store,
          clock: globalThis,
        });
        await exclusive.start({ id: 'b' });
        assert.deepEqual(await listCallerPresences(store), []);
      }
      {
        await using standard = new Pool({
          kind: echoKind(1),
          store,
          clock: globalThis,
        });
        // The presence comes with the first call, beside the open, and a
        // start does not wait for it, so the test waits for the file.
        await standard.start({ id: 'a' });
        await waitFor(
          async () =>
            assert.equal((await listCallerPresences(store)).length, 1),
          { signal: t.signal, interval: 10 },
        );
      }

      assert.deepEqual(await listCallerPresences(store), []);
    });

    test('an owner removes the presence file of a caller program that was killed before its job started, and the job never runs', async (t) => {
      await using folder = await new TemporaryFiles().directory('pool-');
      const store = join(folder.path, 'store.sqlite');
      await using sending = await sender(store);
      {
        // The disposal of a Host kills its program.
        await using _caller = await startHost(store, {
          workers: 0,
          retryLimit: 0,
          call: { id: 'killed' },
        });
        await waitFor(
          async () =>
            assert.equal((await sending.jobs.findJobs(queue)).length, 1),
          { signal: t.signal, interval: 10 },
        );
      }
      assert.equal((await listCallerPresences(store)).length, 1);
      const workers = new HeldWorkers();
      await using owner = heldOwner(store, workers, 'standard');

      await owner.ready();

      await waitFor(
        async () => {
          const [job] = await sending.jobs.findJobs(queue);
          assert.equal(job?.state, 'cancelled');
        },
        { signal: t.signal, interval: 10 },
      );
      assert.equal(workers.running('killed'), false);
      assert.deepEqual(await listCallerPresences(store), []);
    });
  },
);

describe(
  "PoolWorkers on a clock that has attach, as pg-boss's TestClock",
  { concurrency: true },
  () => {
    test('attaches both threads of its store to the clock, and detaches them when it ends', async (t) => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('pool-');
      await using clock = new TestClock(t, start);
      // The clock as the owner sees it, which counts the targets attached.
      let targets = 0;
      const counting: WallClock & AttachableClock = {
        Date: clock.Date,
        performance: clock.performance,
        setTimeout: (callback, ms) => clock.setTimeout(callback, ms),
        clearTimeout: (timer) => clock.clearTimeout(timer),
        attach: async (target) => {
          const attached = await clock.attach(target);
          targets++;
          return {
            [Symbol.asyncDispose]: async () => {
              targets--;
              await attached[Symbol.asyncDispose]();
            },
          };
        },
      };
      const owner = lendingOn(counting, join(folder.path, 'store.sqlite'), {
        size: new Fixed(1),
        startup: new Parallel(),
        eviction: new NoEviction(),
        create: () => {
          const worker = new EchoWorker();
          worker.release();
          return worker;
        },
      });

      // Act
      let attached: number;
      try {
        await owner.ready();
        attached = targets;
      } finally {
        await owner[Symbol.asyncDispose]();
      }

      // Assert
      assert.deepEqual({ attached, after: targets }, { attached: 2, after: 0 });
    });

    test('of sinon, which has no attach, an owner gets ready and ends', async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('pool-');
      const clock = createClock(start);
      await using owner = lendingOn(clock, join(folder.path, 'store.sqlite'), {
        size: new Fixed(1),
        startup: new Parallel(),
        eviction: new NoEviction(),
        create: () => {
          const worker = new EchoWorker();
          worker.release();
          return worker;
        },
      });

      // Act
      const ready = await owner.ready().then(
        () => 'ready',
        (error: unknown) => error,
      );

      // Assert
      assert.equal(ready, 'ready');
    });
  },
);

describe('PoolWorkers on a fake clock', { concurrency: true }, () => {
  test('a running job that the store cancels loses its worker at the next touch, and the other running job keeps its own', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    await using clock = new TestClock(t, start);
    const workers = new HeldWorkers();
    await using owner = await ownerOn(t, clock, folder.path, workers, {
      workers: 2,
      expireInSeconds: 60,
    });
    await using pool = new Pool({
      kind: owner.kind,
      store: owner.store,
      clock,
    });
    const a = await pool.start({ id: 'a' });
    const b = await pool.start({ id: 'b' });
    await untilRunning(t, workers, 'a', 'b');

    await a.cancel();
    await clock.tick(TOUCH_INTERVAL_MS - 10);
    assert.equal(
      workers.killed('a'),
      false,
      'a keeps its worker until the touch',
    );
    await clock.tick(10);

    assert.equal(workers.killed('a'), true);
    assert.equal(workers.killed('b'), false);
    // The killed worker's slot takes the next job on a new worker, while b
    // still runs.
    const c = await pool.start({ id: 'c' });
    await untilRunning(t, workers, 'c');
    assert.notEqual(workers.of('c'), workers.of('a'));
    workers.answer('b');
    workers.answer('c');
    await assert.rejects(a.result(), JobCancelledError);
    assert.deepEqual(await b.result(), { id: 'b' });
    assert.deepEqual(await c.result(), { id: 'c' });
  });

  test('two jobs that end together free both slots for the next two jobs, with no wait for the backstop', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    await using clock = new TestClock(t, start);
    const workers = new HeldWorkers();
    await using owner = await ownerOn(t, clock, folder.path, workers, {
      workers: 2,
      expireInSeconds: 60,
    });
    await using pool = new Pool({
      kind: owner.kind,
      store: owner.store,
      clock,
    });
    await using sending = await sender(owner.store, clock);
    await pool.start({ id: 'a' });
    await pool.start({ id: 'b' });
    await untilRunning(t, workers, 'a', 'b');
    // c and d reach the store with no wake, so a fetch of them can only come
    // from the ends of a and b.
    await sending.jobs.send(queue, { input: { id: 'c' } });
    await sending.jobs.send(queue, { input: { id: 'd' } });

    workers.answer('a');
    workers.answer('b');

    // The fake clock stands still: only the ends of a and b can wake the owner.
    await waitFor(
      () => {
        for (const id of ['c', 'd'])
          assert.ok(workers.running(id), `job ${id} runs`);
      },
      { signal: t.signal, interval: 5 },
    );
  });

  test("the owner kills the worker of a job at the kind's expireInSeconds, not before, and fails the job", async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    await using clock = new TestClock(t, start);
    const workers = new HeldWorkers();
    await using owner = await ownerOn(t, clock, folder.path, workers, {
      workers: 1,
      expireInSeconds: 7,
    });
    await using pool = new Pool({
      kind: owner.kind,
      store: owner.store,
      clock,
    });
    await using sending = await sender(owner.store, clock);
    const hung = await pool.start({ id: 'hung' });
    await untilRunning(t, workers, 'hung');
    // The owner fetched the job at once, with the clock still, so its time
    // limit counts from now.
    const limit = clock.Date.now() + 7_000;

    await clock.tick(limit - 10 - clock.Date.now());
    const [early] = await sending.jobs.findJobs(queue);
    assert.deepEqual([early?.state, workers.killed('hung')], ['active', false]);
    await clock.tick(20);

    assert.equal(workers.killed('hung'), true);
    await assert.rejects(hung.result(), (error) => {
      assert.ok(error instanceof JobFailedError);
      assert.deepEqual(error.cause, new Error('handler execution exceeded 7s'));
      return true;
    });
    // The slot of the killed worker runs the next job on a new worker.
    const next = await pool.start({ id: 'next' });
    await untilRunning(t, workers, 'next');
    assert.notEqual(workers.of('next'), workers.of('hung'));
    workers.answer('next');
    assert.deepEqual(await next.result(), { id: 'next' });
  });

  test('the owner touches each running job every 5 s, so jobs that run past their heartbeat of 10 s stay active and complete', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    await using clock = new TestClock(t, start);
    const workers = new HeldWorkers();
    await using owner = await ownerOn(t, clock, folder.path, workers, {
      workers: 2,
      expireInSeconds: 60,
    });
    await using pool = new Pool({
      kind: owner.kind,
      store: owner.store,
      clock,
    });
    await using sending = await sender(owner.store, clock);
    const jobs = [await pool.start({ id: 'a' }), await pool.start({ id: 'b' })];
    await untilRunning(t, workers, 'a', 'b');

    await clock.tick(6_000);
    const touched = await sending.jobs.findJobs(queue);
    assert.equal(touched.length, 2);
    for (const job of touched) {
      const at =
        present(job.heartbeatOn).getTime() - present(job.startedOn).getTime();
      assert.ok(at >= 5_000, `touched at ${at}`);
      assert.ok(at < 5_100, `touched at ${at}`);
    }
    await clock.tick(19_000);
    const running = await sending.jobs.findJobs(queue);
    assert.deepEqual(
      running.map((job) => job.state),
      ['active', 'active'],
    );
    workers.answer('a');
    workers.answer('b');

    assert.deepEqual(await Promise.all(jobs.map((job) => job.result())), [
      { id: 'a' },
      { id: 'b' },
    ]);
  });

  test("an owner that disposes while its worker hangs ends its disposal at the kind's expireInSeconds and fails the job", async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    await using clock = new TestClock(t, start);
    const workers = new HeldWorkers();
    await using owner = await ownerOn(t, clock, folder.path, workers, {
      workers: 1,
      expireInSeconds: 7,
    });
    await using pool = new Pool({
      kind: owner.kind,
      store: owner.store,
      clock,
    });
    const hung = await pool.start({ id: 'hung' });
    await untilRunning(t, workers, 'hung');
    // The owner fetched the job at once, with the clock still, so its time
    // limit counts from now.
    const limit = clock.Date.now() + 7_000;

    let disposed = false;
    const disposal = owner.dispose().finally(() => {
      disposed = true;
    });
    await clock.tick(limit - 10 - clock.Date.now());
    assert.equal(disposed, false);
    await clock.tick(20);
    await untilAborted(disposal, t.signal);

    assert.equal(workers.killed('hung'), true);
    await assert.rejects(hung.result(), (error) => {
      assert.ok(error instanceof JobFailedError);
      assert.deepEqual(error.cause, new Error('handler execution exceeded 7s'));
      return true;
    });
  });
});

describe('Pool and PoolWorkers across revisions', { concurrency: true }, () => {
  test('once the store holds a newer revision, start and run of an older one reject at once with DeprecatedRevisionError, with no owner anywhere', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await using clock = new TestClock(t, start);
    await using newer = new Pool({ kind: echoKind(2), store, clock });
    // A read waits for the Pool's start, which creates the queue of its
    // revision.
    await newer.stats();
    await using older = new Pool({ kind: echoKind(1), store, clock });

    // The clock stands still, and no owner runs anywhere: only the store can
    // end these waits.
    await assert.rejects(older.start({ id: 'a' }), deprecatedFrom(1, 2));
    await assert.rejects(
      older.run({ id: 'b' }, { signal: t.signal }),
      deprecatedFrom(1, 2),
    );
  });

  test('each job of an older revision that still waits when a newer revision comes rejects its run and the result of each handle with DeprecatedRevisionError', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await using clock = new TestClock(t, start);
    await using older = new Pool({ kind: echoKind(1), store, clock });
    await using other = new Pool({ kind: echoKind(1), store, clock });
    const a = await older.start({ id: 'a' });
    const b = await older.start({ id: 'b' });
    const waits = Promise.allSettled([
      older.run({ id: 'c' }),
      a.result(),
      other.handle(a.id).result(),
      b.result(),
    ]);

    await using newer = new Pool({ kind: echoKind(2), store, clock });
    await newer.stats();
    // Each wait reads the store again at its backstop.
    await clock.tick(1_000);

    const outcomes = await untilAborted(waits, t.signal);
    for (const outcome of outcomes) {
      assert.equal(outcome.status, 'rejected');
      deprecatedFrom(1, 2)(outcome.reason);
    }
  });

  test('an older owner that hears of a newer revision finishes each running job with its output and steps down, so the newer host owns and runs the newer jobs, an identical input as its own job', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await using clock = new TestClock(t, start);
    const olderWorkers = new HeldWorkers();
    const newerWorkers = new HeldWorkers();
    const olderKind = echoKind(1, { policy: 'exclusive' });
    const newerKind = echoKind(2, { policy: 'exclusive' });
    await using older = olderWorkers.offer(clock, store, olderKind);
    await older.offered.ready();
    await using olderPool = new Pool({ kind: olderKind, store, clock });
    const a = await olderPool.start({ id: 'a' });
    const b = await olderPool.start({ id: 'b' });
    await untilRunning(t, olderWorkers, 'a', 'b');

    await using newer = newerWorkers.offer(clock, store, newerKind);
    await using newerPool = new Pool({ kind: newerKind, store, clock });
    const same = await newerPool.start({ id: 'a' });
    const d = await newerPool.start({ id: 'd' });
    // A wait for a newer job tells of it again at each backstop, so the older
    // owner hears of revision 2 while a and b still run.
    const newerOutputs = Promise.all([same.result(), d.result()]);
    const newerOwns = newer.offered.ready();
    await clock.tick(3_000);

    assert.equal(
      await Promise.race([
        newerOwns.then(
          () => 'owns',
          () => 'owns',
        ),
        setImmediate('waits'),
      ]),
      'waits',
    );
    assert.equal(olderWorkers.killed('a'), false);
    assert.equal(olderWorkers.killed('b'), false);
    olderWorkers.answer('a');
    olderWorkers.answer('b');
    assert.deepEqual(await untilAborted(a.result(), t.signal), { id: 'a' });
    assert.deepEqual(await untilAborted(b.result(), t.signal), { id: 'b' });
    await clock.until(newer.offered.ready());
    await untilRunning(t, newerWorkers, 'a', 'd');
    assert.notEqual(same.id, a.id);
    newerWorkers.answerAll();
    assert.deepEqual(await untilAborted(newerOutputs, t.signal), [
      { id: 'a' },
      { id: 'd' },
    ]);
    assert.deepEqual(older.offered.stats, {
      starting: 0,
      idle: 0,
      lent: 0,
      waiting: 0,
    });
  });

  test("an older owner whose running job hangs steps down at the kind's expireInSeconds and fails the job, and the newer host then owns", async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await using clock = new TestClock(t, start);
    const olderWorkers = new HeldWorkers();
    const newerWorkers = new HeldWorkers();
    const olderKind = echoKind(1, { expireInSeconds: 7 });
    await using older = olderWorkers.offer(clock, store, olderKind);
    await older.offered.ready();
    await using olderPool = new Pool({ kind: olderKind, store, clock });
    const hung = await olderPool.start({ id: 'hung' });
    await untilRunning(t, olderWorkers, 'hung');
    // The owner fetched the job at once, with the clock still, so its time
    // limit counts from now.
    const limit = clock.Date.now() + 7_000;

    await using newer = newerWorkers.offer(clock, store, echoKind(2));
    await using newerPool = new Pool({ kind: echoKind(2), store, clock });
    const d = await newerPool.start({ id: 'd' });
    await clock.tick(limit - 10 - clock.Date.now());
    assert.equal(newerWorkers.running('d'), false);
    await clock.tick(20);

    await clock.until(newer.offered.ready());
    await untilRunning(t, newerWorkers, 'd');
    assert.equal(olderWorkers.killed('hung'), true);
    await assert.rejects(untilAborted(hung.result(), t.signal), (error) => {
      assert.ok(error instanceof JobFailedError);
      assert.deepEqual(error.cause, new Error('handler execution exceeded 7s'));
      return true;
    });
    newerWorkers.answer('d');
    assert.deepEqual(await untilAborted(d.result(), t.signal), { id: 'd' });
  });

  test('an older owner that stepped down for a newer revision never owns again: with the newer owner gone and a newer job waiting for 5 s, it starts no worker', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await using clock = new TestClock(t, start);
    const olderWorkers = new HeldWorkers();
    const newerWorkers = new HeldWorkers();
    await using older = olderWorkers.offer(clock, store, echoKind(1));
    await older.offered.ready();
    assert.equal(older.created(), 2);
    await using newerPool = new Pool({ kind: echoKind(2), store, clock });
    {
      await using newer = newerWorkers.offer(clock, store, echoKind(2));
      const d = await newerPool.start({ id: 'd' });
      await clock.until(newer.offered.ready());
      await untilRunning(t, newerWorkers, 'd');
      newerWorkers.answer('d');
      await untilAborted(d.result(), t.signal);
    }
    const created = older.created();

    // The job waits with no owner, and its Pool tells of it again at each
    // backstop.
    await newerPool.start({ id: 'e' });
    await clock.tick(5_000);

    assert.equal(older.created(), created);
    assert.deepEqual(older.offered.stats, {
      starting: 0,
      idle: 0,
      lent: 0,
      waiting: 0,
    });
  });

  test('an older standby that hears of a newer revision never owns, and its ready() rejects with DeprecatedRevisionError', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await using clock = new TestClock(t, start);
    const newerWorkers = new HeldWorkers();
    await using owner = new HeldWorkers().offer(clock, store, echoKind(1));
    await owner.offered.ready();
    await using standby = new HeldWorkers().offer(clock, store, echoKind(1));
    const ready = Promise.allSettled([standby.offered.ready()]);
    await using newer = newerWorkers.offer(clock, store, echoKind(2));
    await using newerPool = new Pool({ kind: echoKind(2), store, clock });

    const d = await newerPool.start({ id: 'd' });

    await clock.until(newer.offered.ready());
    await untilRunning(t, newerWorkers, 'd');
    const [outcome] = await untilAborted(ready, t.signal);
    assert.equal(outcome.status, 'rejected');
    deprecatedFrom(1, 2)(outcome.reason);
    assert.equal(standby.created(), 0);
    newerWorkers.answer('d');
    assert.deepEqual(await untilAborted(d.result(), t.signal), { id: 'd' });
  });

  test('an older host that starts while a newer host owns never campaigns, and its ready() rejects with DeprecatedRevisionError at once', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await using clock = new TestClock(t, start);
    await using newer = new HeldWorkers().offer(clock, store, echoKind(2));
    await newer.offered.ready();

    await using older = new HeldWorkers().offer(clock, store, echoKind(1));

    // The clock stands still: the newer host owns for as long as it lives and
    // a campaign's back-off never ends, so only the store can end this wait.
    await assert.rejects(
      untilAborted(older.offered.ready(), t.signal),
      deprecatedFrom(1, 2),
    );
    assert.equal(older.created(), 0);
  });

  test('a newer host that starts takes over with no job sent: an older owner with no running job steps down, and an older standby never owns', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await using clock = new TestClock(t, start);
    await using owner = new HeldWorkers().offer(clock, store, echoKind(1));
    await owner.offered.ready();
    await using standby = new HeldWorkers().offer(clock, store, echoKind(1));
    const standbyReady = Promise.allSettled([standby.offered.ready()]);

    await using newer = new HeldWorkers().offer(clock, store, echoKind(2));

    await clock.until(newer.offered.ready());
    assert.deepEqual(owner.offered.stats, {
      starting: 0,
      idle: 0,
      lent: 0,
      waiting: 0,
    });
    assert.equal(standby.created(), 0);
    const [outcome] = await untilAborted(standbyReady, t.signal);
    assert.equal(outcome.status, 'rejected');
    deprecatedFrom(1, 2)(outcome.reason);
  });

  test('a host learns of the newest revision when the store holds more queues of the kind than one read gives', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await using clock = new TestClock(t, start);
    await using older = new Pool({ kind: echoKind(1), store, clock });
    await older.stats();
    // Hosts of revisions 2 to 100 and 999 started on the store. By the bytes
    // of their names, echo.r999 comes after echo.r99, on the second read.
    await using sending = await sender(store, clock);
    for (let revision = 2; revision <= 100; revision++)
      await sending.jobs.createQueue(`echo.r${revision}`);
    await sending.jobs.createQueue('echo.r999');

    await assert.rejects(older.start({ id: 'a' }), deprecatedFrom(1, 999));
  });

  test('the stats of a Pool count the jobs of its own revision only', async (t) => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = join(folder.path, 'store.sqlite');
    await using clock = new TestClock(t, start);
    await using older = new Pool({ kind: echoKind(1), store, clock });
    await older.start({ id: 'a' });
    await older.start({ id: 'b' });
    await using newer = new Pool({ kind: echoKind(2), store, clock });
    await newer.start({ id: 'c' });

    // The counts come from the store's monitor, which counts each second.
    await clock.tick(2_000);

    assert.deepEqual(await older.stats(), { waiting: 2, running: 0 });
    assert.deepEqual(await newer.stats(), { waiting: 1, running: 0 });
  });
});

type BossClock = NonNullable<SqliteJobQueueOptions['clock']>;

/**
 * Workers in the test process. run holds each job until the test answers it,
 * and kill only records the kill and ends the worker, so a killed job never
 * answers.
 */
class HeldWorkers {
  readonly #jobs = new Map<string, HeldJob>();
  readonly #killed = new Set<HeldWorker>();

  create = (): HeldWorker => new HeldWorker(this.#jobs, this.#killed);

  running(id: string): boolean {
    return this.#jobs.has(id);
  }

  /** The worker that ran the job. */
  of(id: string): HeldWorker {
    return this.#job(id).worker;
  }

  /** Whether the worker that ran the job was killed. */
  killed(id: string): boolean {
    return this.#killed.has(this.of(id));
  }

  answer(id: string): void {
    this.#job(id).answer();
  }

  answerAll(): void {
    for (const { answer } of this.#jobs.values()) answer();
  }

  /**
   * PoolWorkers of `kind` in the test process on `clock`, with two of these
   * workers, which owns or stands by; `created()` counts the workers it
   * started.
   */
  offer(
    clock: WallClock,
    store: string,
    kind: WorkerKind<{ id: string }, { id: string }>,
  ) {
    let created = 0;
    const offered = new PoolWorkers({
      kind,
      store,
      clock,
      create: () => {
        created++;
        return this.create();
      },
      size: new Fixed(2),
      startup: new Parallel(),
      eviction: new NoEviction(),
    });
    return {
      offered,
      created: () => created,
      /** Answers every held job first, so a failed test does not wait for a time limit on a clock that stands still. */
      [Symbol.asyncDispose]: () => {
        this.answerAll();
        return offered[Symbol.asyncDispose]();
      },
    };
  }

  #job(id: string): HeldJob {
    const job = this.#jobs.get(id);
    assert.ok(job, `job ${id} never ran`);
    return job;
  }
}

interface HeldJob {
  readonly worker: HeldWorker;
  readonly answer: () => void;
}

class HeldWorker implements Worker<{ id: string }, { id: string }> {
  readonly #exit = new Latch();
  readonly #jobs: Map<string, HeldJob>;
  readonly #killed: Set<HeldWorker>;

  constructor(jobs: Map<string, HeldJob>, killed: Set<HeldWorker>) {
    this.#jobs = jobs;
    this.#killed = killed;
  }

  run(input: { id: string }): Promise<{ id: string }> {
    const answered = Promise.withResolvers<{ id: string }>();
    this.#jobs.set(input.id, {
      worker: this,
      answer: () => answered.resolve({ id: input.id }),
    });
    return answered.promise;
  }

  exited(): Promise<void> {
    return this.#exit.wait();
  }

  kill(): void {
    this.#killed.add(this);
    this.#exit.open();
  }

  async close(): Promise<void> {
    this.#exit.open();
  }
}

// The message of a worker that cannot serve now.
const BUSY = 'Vision is at capacity';

/**
 * Workers in the test process that cannot serve now for the first `warmUps`
 * warm-ups and the first `runs` runs of them all, and then serve: a run
 * answers its input. With `failure`, each run fails with a plain Error of it.
 */
class BusyWorkers {
  readonly created: BusyWorker[] = [];
  runs = 0;
  #warmUps: number;
  #runs: number;
  readonly #failure: string | undefined;

  constructor(options: { warmUps: number; runs: number; failure?: string }) {
    this.#warmUps = options.warmUps;
    this.#runs = options.runs;
    this.#failure = options.failure;
  }

  create = (): BusyWorker => {
    const worker = new BusyWorker(this);
    this.created.push(worker);
    return worker;
  };

  warmUp(): void {
    if (this.#warmUps === 0) return;
    this.#warmUps--;
    throw new WorkerUnavailableError(BUSY);
  }

  run(input: { id: string }): { id: string } {
    this.runs++;
    if (this.#failure !== undefined) throw new Error(this.#failure);
    if (this.#runs > 0) {
      this.#runs--;
      throw new WorkerUnavailableError(BUSY);
    }
    return { id: input.id };
  }
}

class BusyWorker implements Worker<{ id: string }, { id: string }> {
  readonly #workers: BusyWorkers;
  readonly #exit = new Latch();

  constructor(workers: BusyWorkers) {
    this.#workers = workers;
  }

  async ready(): Promise<void> {
    this.#workers.warmUp();
  }

  async run(input: { id: string }): Promise<{ id: string }> {
    return this.#workers.run(input);
  }

  exited(): Promise<void> {
    return this.#exit.wait();
  }

  kill(): void {
    this.#exit.open();
  }

  async close(): Promise<void> {
    this.#exit.open();
  }
}

/** PoolWorkers of the "echo" kind with one slot, whose workers start when a job needs one. */
function busyOwner(
  clock: WallClock,
  folder: string,
  workers: BusyWorkers,
  settings: { retryLimit: number; expireInSeconds: number },
) {
  const store = join(folder, 'store.sqlite');
  const kind = new WorkerKind<{ id: string }, { id: string }>({
    name: 'echo',
    revision: 1,
    policy: 'standard',
    ...settings,
  });
  const owner = new PoolWorkers({
    kind,
    store,
    clock,
    create: workers.create,
    size: new Fixed(1),
    startup: new OnDemand(),
    eviction: new NoEviction(),
  });
  return {
    store,
    kind,
    /** Disposes the owner: a job that waits a back-off fails its attempt. */
    dispose: () => owner[Symbol.asyncDispose](),
    [Symbol.asyncDispose]: () => owner[Symbol.asyncDispose](),
  };
}

/** Waits in real time, with the clock still, until the owner created `count` workers. */
async function untilCreated(
  t: TestContext,
  workers: BusyWorkers,
  count: number,
): Promise<void> {
  await waitFor(() => assert.equal(workers.created.length, count), {
    signal: t.signal,
    interval: 5,
  });
}

/** Waits in real time, with the clock still, until the workers ran `count` times. */
async function untilRuns(
  t: TestContext,
  workers: BusyWorkers,
  count: number,
): Promise<void> {
  await waitFor(() => assert.equal(workers.runs, count), {
    signal: t.signal,
    interval: 5,
  });
}

/** PoolWorkers of the "echo" kind in the test process, once it owns. */
async function ownerOn(
  t: TestContext,
  clock: WallClock,
  folder: string,
  workers: HeldWorkers,
  settings: { workers: number; expireInSeconds: number },
) {
  const store = join(folder, 'store.sqlite');
  let created = 0;
  const kind = new WorkerKind<{ id: string }, { id: string }>({
    name: 'echo',
    revision: 1,
    policy: 'standard',
    retryLimit: 0,
    expireInSeconds: settings.expireInSeconds,
  });
  const owner = new PoolWorkers({
    kind,
    store,
    clock,
    create: () => {
      created++;
      return workers.create();
    },
    size: new Fixed(settings.workers),
    startup: new Parallel(),
    eviction: new NoEviction(),
  });
  await waitFor(() => assert.ok(created > 0, 'the owner'), {
    signal: t.signal,
    interval: 5,
  });
  return {
    store,
    kind,
    /** Disposes the owner: its running jobs end by themselves or at the time limit. */
    dispose: () => owner[Symbol.asyncDispose](),
    /** Answers every held job first, so a failed test does not wait for a time limit on a clock that stands still. */
    [Symbol.asyncDispose]: () => {
      workers.answerAll();
      return owner[Symbol.asyncDispose]();
    },
  };
}

/**
 * Waits in real time, with the clock still, until each job of `ids` runs on a
 * worker: the owner hears of each job at once, and a worker's start and the
 * election take real I/O.
 */
async function untilRunning(
  t: TestContext,
  workers: HeldWorkers,
  ...ids: string[]
): Promise<void> {
  await waitFor(
    () => {
      for (const id of ids) assert.ok(workers.running(id), `job ${id} runs`);
    },
    { signal: t.signal, interval: 5 },
  );
}

/**
 * pg-boss's clock, which the queue takes, on the test's clock: a copy of
 * bossClock() of src/store.ts (docs/copied-code.md), which the package does
 * not export. The clock's attach stays, so the queue's thread attaches its
 * idle() as the store's threads do.
 */
function bossClock(clock: TestClock): BossClock {
  const boss: BossClock = {
    now: () => clock.Date.now(),
    setTimeout: (callback, ms) => clock.setTimeout(callback, ms),
    clearTimeout: (timer) => clock.clearTimeout(timer),
    setInterval: (callback, ms) => new Interval(clock, callback, ms),
    clearInterval: (interval) => {
      if (interval instanceof Interval) interval.clear();
    },
  };
  const attach: AttachableClock['attach'] = (target) => clock.attach(target);
  return Object.assign(boss, { attach });
}

/** A repeating timer made of one timer at a time on the clock: a copy of Interval of src/store.ts. */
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

/** The value, or an error when there is none. */
function present<T>(value: T | null | undefined): T {
  if (value === null || value === undefined)
    throw new Error('The test expects a value here.');
  return value;
}

interface LockWaitReport {
  waitedForTheLock: boolean;
  result: { output: string } | { error: string };
  mainLateness: number;
  controlLateness: number;
}

function isLockWaitReport(value: unknown): value is LockWaitReport {
  return (
    typeof value === 'object' &&
    value !== null &&
    'waitedForTheLock' in value &&
    'result' in value &&
    'mainLateness' in value &&
    typeof value.mainLateness === 'number' &&
    'controlLateness' in value &&
    typeof value.controlLateness === 'number'
  );
}

/** The address of the caller that the envelope of a job names. */
function callerAddress(envelope: unknown): string {
  if (
    typeof envelope === 'object' &&
    envelope !== null &&
    'caller' in envelope &&
    typeof envelope.caller === 'string'
  )
    return envelope.caller;
  throw new TypeError('The job names no caller.');
}

/** Waits until the store has `count` jobs of the queue, each settled or cancelled. */
function settled(t: TestContext, jobs: SqliteJobQueue, count: number) {
  return waitFor(
    async () => {
      const found = await jobs.findJobs(queue);
      assert.equal(found.length, count);
      for (const job of found)
        assert.match(job.state, /^(completed|failed|cancelled)$/);
      return found;
    },
    { signal: t.signal, interval: 20 },
  );
}

// A real child process: it warms up when the test releases it, then echoes
// each line back. A line "hang" never gets an answer.
const script = `
const lines = require('node:readline').createInterface({ input: process.stdin });
let ready = false;
lines.on('line', (line) => {
  if (!ready) {
    if (line === 'go') { ready = true; process.stdout.write('ready\\n'); }
    if (line === 'fail') process.exit(3);
    return;
  }
  if (line.startsWith('sleep ')) setTimeout(() => process.stdout.write(line + '\\n'), Number(line.slice(6)));
  else if (line !== 'hang') process.stdout.write(line + '\\n');
});
`;

class EchoWorker implements Worker<string, string> {
  readonly #process = new Latch<Process<'pipe', 'pipe', 'pipe'>>();
  readonly #waiting: ((line: string) => void)[] = [];
  readonly #warm = new Latch<PromiseSettledResult<void>>();
  // Dead once the pool kills it or its process ends.
  #phase: 'running' | 'killed' | 'ended' = 'running';
  // The work of the process that a step of the test's clock waits for: the
  // warm-up once the test let it begin, each line that gets an answer, and
  // the exit once the pool told the worker to end.
  readonly #work = new WaitGroup();
  #inFlight = 0;

  constructor() {
    void new Command(process.execPath, ['-e', script], {
      name: 'echo worker',
      env: process.env,
      clock: globalThis,
    })
      .start()
      .then(async (echo) => {
        this.#process.open(echo);
        void echo.ended.then(() => {
          this.#phase = 'ended';
          this.changed();
        });
        for await (const line of echo.lines()) this.#waiting.shift()?.(line);
      });
    this.#next().then(
      () => this.#warm.open({ status: 'fulfilled', value: undefined }),
      (reason: unknown) => this.#warm.open({ status: 'rejected', reason }),
    );
  }

  async pid(): Promise<number> {
    return (await this.#process.wait()).pid;
  }

  get dead(): boolean {
    return this.#phase !== 'running';
  }

  async ready(): Promise<void> {
    const warm = await this.#warm.wait();
    if (warm.status === 'rejected') throw warm.reason;
  }

  async exited(): Promise<void> {
    await (
      await this.#process.wait()
    ).ended;
  }

  /** Resolves once no work of the process is in flight: true when it had to wait. */
  async idle(): Promise<boolean> {
    if (this.#inFlight === 0) return false;
    await this.#work.wait({ signal: undefined });
    return true;
  }

  release(): void {
    this.#write('go');
    this.#track(this.#warm.wait());
  }

  fail(): void {
    this.#write('fail');
    this.#track(this.#warm.wait());
  }

  run(text: string): Promise<string> {
    this.#write(text);
    const answer = this.#next();
    if (text !== 'hang') this.#track(answer);
    return answer;
  }

  /** A worker that can change a condition of the test was told to end, or ended. */
  protected changed(): void {}

  #track(work: Promise<unknown>): void {
    const token = this.#work.add();
    this.#inFlight++;
    const end = () => {
      this.#inFlight--;
      token[Symbol.dispose]();
    };
    work.then(end, end);
  }

  #write(line: string): void {
    void this.#process.wait().then((echo) => echo.stdin.write(`${line}\n`));
  }

  #next(): Promise<string> {
    return new Promise((resolve, reject) => {
      this.#waiting.push(resolve);
      void this.exited().then(() => reject(new Error('Echo worker exited')));
    });
  }

  kill(): void {
    if (this.#phase === 'running') this.#phase = 'killed';
    this.#track(this.exited());
    this.changed();
    void this.#process.wait().then((echo) => echo.signal('SIGTERM'));
  }

  async close(): Promise<void> {
    this.#track(this.exited());
    this.changed();
    const echo = await this.#process.wait();
    echo.stdin.end();
    await echo.ended;
  }
}

/**
 * A program that answers each JSON line with itself and exits with code 3 at
 * "exit". At "up" it starts a child outside its group and answers with the pid.
 * The child has its stdout, so stdout stays open for the grace of a stop, 5 s,
 * after the exit, also when `close()` runs that stop. With no stop the child ends
 * after 60 s, so a wait that lasts until the outputs close ends too, and fails
 * its assertion. The SIGTERM handler lets the answer with the pid go out before
 * the program ends, so no child is left that the worker does not know.
 */
const holdsOutput = `
const { spawn } = require('node:child_process');
process.on('SIGTERM', () => process.exit());
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  if (line === '"exit"') process.exit(3);
  const answer = line === '"up"'
    ? spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { detached: true, stdio: ['ignore', 'inherit', 'ignore'] }).pid
    : line;
  process.stdout.write(answer + '\\n');
});
`;

/** A worker over a Coprocess whose stdout stays open after the exit of its program. */
class HeldOutputWorker implements Worker<string, string> {
  readonly #helper = new Latch<Coprocess>();
  readonly #killed = new Latch();

  /** Calls `onClose` once the program has exited and its outputs have closed. */
  constructor(onClose: () => void) {
    void new Command(process.execPath, ['-e', holdsOutput], {
      name: 'Helper',
      env: {},
      clock: globalThis,
    })
      .start()
      .then((started) => {
        void started.ended.then(onClose);
        this.#helper.open(new Coprocess(started));
      });
  }

  /** Starts the child, which a `kill()` ends, also one that came before the answer. */
  async ready(): Promise<void> {
    const child = Number(await this.run('up'));
    void this.#killed.wait().then(() => {
      try {
        process.kill(child, 'SIGKILL');
      } catch (error) {
        // The child ended by itself, after its 60 s.
        if (
          !Error.isError(error) ||
          !('code' in error) ||
          error.code !== 'ESRCH'
        )
          throw error;
      }
    });
  }

  async run(text: string): Promise<string> {
    return String(await (await this.#helper.wait()).request(text));
  }

  async exited(): Promise<unknown> {
    return (await this.#helper.wait()).process.exited;
  }

  /** Ends the program alone, and not its child. */
  async endProgram(): Promise<void> {
    const helper = await this.#helper.wait();
    helper.process.signal('SIGKILL');
    await helper.process.exited;
  }

  /** Ends the child, which holds stdout, so that `close()` need not wait out the grace. */
  kill(): void {
    this.#killed.open();
    void this.#helper.wait().then((helper) => helper.process.stop());
  }

  async close(): Promise<void> {
    await (await this.#helper.wait()).close();
  }
}

// A sizing the test steers, which keeps every sample the pool reports.
class Steered implements Sizing {
  readonly ceiling = 2;
  current = 2;
  kept = 2;
  readonly samples: Sample[] = [];

  record(sample: Sample): void {
    this.samples.push(sample);
  }
}

/** PoolWorkers of the "echo" kind, whose input and output are a line, on the real clock. */
function lending(
  store: string,
  options: Parameters<typeof lendingOn>[2],
): PoolWorkers<string, string> {
  return lendingOn(globalThis, store, options);
}

/** PoolWorkers of the "echo" kind, whose input and output are a line, on `clock`. */
function lendingOn(
  clock: WallClock,
  store: string,
  options: {
    size: Sizing;
    startup: Startup;
    eviction: Eviction;
    create: () => Worker<string, string>;
  },
): PoolWorkers<string, string> {
  return new PoolWorkers({ kind: echo(), store, clock, ...options });
}

/** The "echo" kind, or a kind of `name` with its rules, whose input and output are a line, run once, for at most 60 s. */
function echo(name = 'echo'): WorkerKind<string, string> {
  return new WorkerKind<string, string>({
    name,
    revision: 1,
    policy: 'standard',
    retryLimit: 0,
    expireInSeconds: 60,
  });
}

/**
 * A worker of a real process, which warms up as EchoWorker does, and whose
 * run does `work` on the test's clock in place of a line to the process, as a
 * job of Pool.use did its work beside the worker.
 */
class Working extends EchoWorker {
  readonly #work: () => Promise<void>;
  readonly #changes: Conditions;

  constructor(work: () => Promise<void>, changes: Conditions) {
    super();
    this.#work = work;
    this.#changes = changes;
  }

  override async run(text: string): Promise<string> {
    // The pool lent the worker before the run: what it lends changed.
    this.#changes.check();
    await this.#work();
    return text;
  }

  protected override changed(): void {
    this.#changes.check();
  }
}

/**
 * An EchoWorker that answers the line "pid" with its process id, and whose
 * run of a line in `holds` waits for that latch first.
 */
class Pid extends EchoWorker {
  readonly #holds: Record<string, Latch>;

  constructor(holds: Record<string, Latch>) {
    super();
    this.#holds = holds;
  }

  override async run(text: string): Promise<string> {
    await this.#holds[text]?.wait();
    return text === 'pid' ? String(await this.pid()) : super.run(text);
  }
}

/**
 * An EchoWorker whose run waits for `hold` of its line before it sends the
 * line, and pushes the time of `clock` to `ends` when the run ends, so a test
 * knows when the idle wait of the worker began.
 */
class Held extends EchoWorker {
  readonly #hold: (text: string) => Promise<void>;
  readonly #clock: WallClock;
  readonly #ends: number[];

  constructor(
    hold: (text: string) => Promise<void>,
    clock: WallClock,
    ends: number[],
  ) {
    super();
    this.#hold = hold;
    this.#clock = clock;
    this.#ends = ends;
  }

  override async run(text: string): Promise<string> {
    await this.#hold(text);
    const echoed = await super.run(text);
    this.#ends.push(this.#clock.Date.now());
    return echoed;
  }
}

/**
 * The conditions that a test waits for, each a promise. A condition is
 * checked when it is made and at each event of the test that can change what
 * it reads: a worker created, a run that starts or ends, a worker told to
 * end, a worker's exit.
 */
class Conditions {
  readonly #waiting = new Set<{
    readonly holds: () => boolean;
    readonly met: Latch;
  }>();

  /** Resolves once `holds` returns true. */
  when(holds: () => boolean): Promise<void> {
    if (holds()) return Promise.resolve();
    const met = new Latch();
    this.#waiting.add({ holds, met });
    return met.wait();
  }

  /** An event that can change a condition happened. */
  check(): void {
    for (const condition of this.#waiting)
      if (condition.holds()) {
        this.#waiting.delete(condition);
        condition.met.open();
      }
  }
}

/** Waits for the warm-ups, the lines in flight and the exits of `workers`: true when it had to wait. */
async function workersIdle(workers: readonly EchoWorker[]): Promise<boolean> {
  const waited = await Promise.all(workers.map((worker) => worker.idle()));
  return waited.includes(true);
}

/**
 * Waits in real time, with the clock still, until each of `workers` that the
 * owner let go has exited: no more of them run than the owner holds. A worker
 * exits some milliseconds of real time after the owner closes it.
 */
async function untilExited(
  t: TestContext,
  owner: PoolWorkers<string, string>,
  workers: readonly EchoWorker[],
): Promise<void> {
  await waitFor(() => assert.ok(alive(workers) <= holds(owner)), {
    signal: t.signal,
    interval: 5,
  });
}

/** The workers that have not exited. */
function alive(workers: readonly EchoWorker[]): number {
  return workers.filter((worker) => !worker.dead).length;
}

/** The workers that the owner holds: those that start, idle or are lent. */
function holds(owner: PoolWorkers<string, string>): number {
  const { starting, idle, lent } = owner.stats;
  return starting + idle + lent;
}

/**
 * On disposal, owns the store's pool of the "echo" kind and hands it over. A
 * host that a test killed while it owned leaves the socket file of its
 * election pipe in the temporary folder of the system. The next owner removes
 * that file, and its hand-over removes its own (election ADR 0005). It offers
 * no worker, so it takes no job that a test left in the store. Dispose it
 * after each host of the test ended: a live owner keeps its term.
 */
function succeedLastOwner(store: string): AsyncDisposable {
  return {
    async [Symbol.asyncDispose]() {
      await using successor = lending(store, {
        size: new Fixed(0),
        startup: new OnDemand(),
        eviction: new NoEviction(),
        create: () => new EchoWorker(),
      });
      await successor.ready();
    },
  };
}

/** The "echo" kind of `revision`, whose input and output are an id, run once. */
function echoKind(
  revision: number,
  settings: {
    policy?: 'standard' | 'exclusive';
    expireInSeconds?: number;
  } = {},
): WorkerKind<{ id: string }, { id: string }> {
  return new WorkerKind({
    name: 'echo',
    revision,
    policy: settings.policy ?? 'standard',
    retryLimit: 0,
    expireInSeconds: settings.expireInSeconds ?? 60,
  });
}

/** Checks a DeprecatedRevisionError of the "echo" kind, as assert.rejects takes a check. */
function deprecatedFrom(revision: number, newest: number) {
  return (error: unknown): true => {
    assert.ok(error instanceof DeprecatedRevisionError, String(error));
    assert.deepEqual(
      { kind: error.kind, revision: error.revision, newest: error.newest },
      { kind: 'echo', revision, newest },
    );
    assert.match(error.message, /Update the host\.$/);
    return true;
  };
}

/**
 * The presence files of the callers on the store at `store` (#5424): the
 * folder beside the store, which no public operation lists.
 */
async function listCallerPresences(store: string): Promise<string[]> {
  try {
    return await readdir(`${store}.callers`);
  } catch (error) {
    if (Reflect.get(Object(error), 'code') === 'ENOENT') return [];
    throw error;
  }
}
