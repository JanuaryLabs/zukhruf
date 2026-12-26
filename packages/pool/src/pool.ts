import { hash, randomUUID } from 'node:crypto';
import type { Socket } from 'node:net';
import { basename } from 'node:path';

import { Cond, Future, WaitGroup, type WallClock, delay } from '@zukhruf/async';
import { PipeEndpoint, type PipeServer } from '@zukhruf/pipes';
import { ErrorCodec } from '@zukhruf/rpc';

import {
  DisposedError,
  JobCancelledError,
  JobFailedError,
  JobNotFoundError,
  failureFromOutput,
} from './errors.ts';
import { PoolWarning } from './pool-warning.ts';
import { Store, StoreFile } from './store.ts';
import {
  type WorkerKind,
  newJobChannel,
  outputChannel,
} from './worker-kind.ts';

// The read of the store that finds an output that no wake told of, at which
// a job that still waits tells the owners of it again (ADR 0018).
const BACKSTOP = 1_000;

// Makes the failure of a job again from the store: an instance of a native
// class, or an error with the name of any other class.
const errorCodec = new ErrorCodec([]);

/** The job counts of the kind in the store, the same from every host (ADR 0013). */
export interface JobCounts {
  /** Jobs that wait for a worker, also those that wait for a retry. */
  readonly waiting: number;
  /** Jobs that a worker runs. */
  readonly running: number;
}

/** One job in the store: its id, a wait for its output, and its cancel (ADR 0026). */
export interface JobHandle<Output> {
  /** The id of the job in the store. */
  readonly id: string;
  /** Waits for the output. The abort of the signal ends only this wait. */
  result(options?: { signal?: AbortSignal }): Promise<Output>;
  /** A leave for a shared job; a drop or a kill for any other job. */
  cancel(): Promise<void>;
}

/** The wake of a job whose output some results wait for. */
interface Wake {
  readonly cond: Cond;
  waits: number;
  // Counts the outputs told of the job. One that comes while a result reads
  // the store finds no wait on the cond, so each result compares the count
  // from before its read.
  heard: number;
}

/**
 * Sends jobs of one kind to the store, and waits for their outputs (ADR
 * 0013). It holds no worker: the owner of the kind's workers on this
 * computer, a PoolWorkers of any host, runs them. It listens on "an output"
 * before it sends, tells the owners of each job on "a new job", and reads the
 * store at each wake and at the backstop (ADR 0018).
 */
export class Pool<Input, Output> implements AsyncDisposable {
  readonly #kind: WorkerKind<Input, Output>;
  readonly #clock: WallClock;
  readonly #store: Store<Input, Output>;
  readonly #disposed = new AbortController();
  // Settles when the first disposal ended, so every disposal waits for it.
  readonly #closed = new Future<void>();
  readonly #wakes = new Map<string, Wake>();
  // The calls of start, result, cancel and stats that have not ended: the
  // disposal closes the store only after each one ended (ADR 0028).
  readonly #calls = new WaitGroup();
  // The sends of the runs that wait: their disposal cancels their jobs (ADR
  // 0013). A send whose answer is still in the store's thread has its job in
  // the store already, so the disposal waits for each send.
  readonly #runs = new Set<Future<JobHandle<Output>>>();
  // The pipe at which the owner connects to the caller of each run, from the
  // first call to the disposal, and the connections it took: a closed one
  // tells the owner that the caller is gone (ADR 0021). A job of an exclusive
  // kind may be shared, and a caller of a shared job that is gone only leaves
  // it, so a Pool of an exclusive kind serves no pipe.
  #callers: Callers;
  readonly #owners = new Set<Socket>();

  constructor(options: {
    kind: WorkerKind<Input, Output>;
    /** The path of the store's SQLite file, such as `computerStore(process.env)` (ADR 0015). */
    store: string;
    /** The clock of the backstop: `globalThis` in production. */
    clock: WallClock;
  }) {
    this.#kind = options.kind;
    this.#clock = options.clock;
    this.#callers =
      options.kind.policy === 'standard'
        ? { kind: 'unserved' }
        : { kind: 'none' };
    const output = outputChannel(options.kind);
    // Opens nothing: the first call that reaches the store opens it.
    const store = new Store(
      new StoreFile(options.store),
      options.clock,
      options.kind,
      output,
    );
    this.#store = store;
    const { queue } = options.kind;
    store.queue.on('error', (error) =>
      process.emitWarning(
        new PoolWarning(error, { code: 'ZUKHRUF_POOL_QUEUE_ERROR', queue }),
      ),
    );
    store.notifications.on('error', (error) =>
      process.emitWarning(
        new PoolWarning(error, {
          code: 'ZUKHRUF_POOL_NOTIFICATIONS_ERROR',
          queue,
        }),
      ),
    );
    store.notifications.on('warning', (error) =>
      process.emitWarning(
        new PoolWarning(error, {
          code: 'ZUKHRUF_POOL_NOTIFICATIONS_WARNING',
          queue,
        }),
      ),
    );
    store.notifications.on('notification', ({ channel, payload }) => {
      if (channel !== output) return;
      const wake = this.#wakes.get(payload);
      if (wake === undefined) return;
      wake.heard++;
      wake.cond.broadcast();
    });
  }

  /**
   * Sends the job, and resolves with its handle once the store has it. A
   * started job has no caller: it runs to its end or its cancel (ADR 0026),
   * also when a disposal that came before the store's answer rejects the
   * start with DisposedError.
   */
  start(input: Input): Promise<JobHandle<Output>> {
    return this.#call((store) => this.#send(store, { input }));
  }

  /**
   * A call of the store for a public method. It rejects with DisposedError
   * when the disposal came before the call or before the call ended, and the
   * disposal closes the store only after the call ended, so no call meets a
   * closed store.
   */
  async #call<T>(
    call: (store: Store<Input, Output>) => Promise<T>,
  ): Promise<T> {
    this.#disposed.signal.throwIfAborted();
    using _call = this.#calls.add();
    await this.#open();
    const answer = await call(this.#store);
    this.#disposed.signal.throwIfAborted();
    return answer;
  }

  async #send(
    store: Store<Input, Output>,
    envelope: { input: Input; caller?: string },
  ): Promise<JobHandle<Output>> {
    const { input } = envelope;
    // A deprecated revision sends nothing, as SWF refuses a task of a
    // deprecated type (ADR 0022).
    await this.#refuseDeprecated(store);
    // Callers that give identical inputs of an exclusive kind share one job
    // (ADR 0014).
    const key = this.#kind.policy === 'exclusive' ? sha256(input) : null;
    let id: string | null = null;
    while (id === null) {
      // A disposal that came while the send read the store sends no job.
      this.#disposed.signal.throwIfAborted();
      id = await store.queue.send(
        this.#kind.queue,
        envelope,
        key === null ? {} : { singletonKey: key },
      );
      if (id !== null) break;
      if (key === null)
        throw new Error(
          `The queue ${this.#kind.queue} refused a job with no key.`,
        );
      id = await this.#shared(store, key);
    }
    store.tell(newJobChannel(this.#kind), String(this.#kind.revision));
    return this.handle(id);
  }

  /** The handle of a job of this kind and revision that any host started. It reads nothing. */
  handle(id: string): JobHandle<Output> {
    return {
      id,
      result: (options) => this.#result(id, options?.signal),
      cancel: () => this.#cancel(id),
    };
  }

  /**
   * Starts the job and waits for its output. The abort of the signal cancels
   * the job, and the run rejects with the signal's reason (ADR 0019).
   */
  async run(input: Input, options?: { signal?: AbortSignal }): Promise<Output> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    this.#disposed.signal.throwIfAborted();
    const sent = Future.run(() => this.#sendRun(input));
    this.#runs.add(sent);
    try {
      const handle = await sent.wait();
      try {
        return await handle.result(options);
      } catch (error) {
        if (signal?.aborted && error === signal.reason) {
          try {
            await handle.cancel();
          } catch (failed) {
            throw new SuppressedError(
              failed,
              error,
              'The cancel of an aborted run failed.',
            );
          }
        }
        throw error;
      }
    } finally {
      this.#runs.delete(sent);
    }
  }

  async #sendRun(input: Input): Promise<JobHandle<Output>> {
    const pipe = await this.#open();
    const envelope =
      pipe === null
        ? { input }
        : { input, caller: (await pipe.wait()).server.endpoint.address.path };
    return this.#send(this.#store, envelope);
  }

  /**
   * Opens the store, and then starts to serve the pipe of a standard kind,
   * whose presence file is in the folder of the store, so it comes after the
   * store's check of the folder. Only a run waits for the pipe: a job of any
   * other call carries no caller (ADR 0026). It resolves with the pipe, or
   * with null for an exclusive kind.
   */
  async #open(): Promise<Future<CallerPipe> | null> {
    await this.#store.start();
    // A disposal that came while the store opened serves no pipe.
    this.#disposed.signal.throwIfAborted();
    const callers = this.#callers;
    if (callers.kind === 'none') return null;
    if (callers.kind === 'served') return callers.pipe;
    const served: Extract<Callers, { kind: 'served' }> = {
      kind: 'served',
      pipe: Future.run(() => this.#serveCallers()),
    };
    this.#callers = served;
    // Unserves a pipe that failed before any run that waits for it resumes,
    // so the next call serves it again, as the store opens again.
    void served.pipe.wait().catch(() => {
      if (this.#callers === served) this.#callers = { kind: 'unserved' };
    });
    return served.pipe;
  }

  // The pipe does not keep the program alive.
  async #serveCallers(): Promise<CallerPipe> {
    const { queue } = this.#kind;
    const endpoint = new PipeEndpoint(randomUUID(), { prefix: 'zukhruf-pool' });
    // The presence comes before the address goes into any job, so an owner
    // whose connect is refused can tell a busy caller from a gone one (#5424).
    const presence = await this.#store.callers.join(
      basename(endpoint.address.path),
      { clock: this.#clock },
    );
    const server = await endpoint
      .listen((socket) => {
        socket.unref();
        this.#owners.add(socket);
        socket.on('error', (error) =>
          process.emitWarning(
            new PoolWarning(error, {
              code: 'ZUKHRUF_POOL_OWNER_CONNECTION_ERROR',
              queue,
            }),
          ),
        );
        socket.once('close', () => {
          this.#owners.delete(socket);
        });
      })
      .catch(async (error: unknown) => {
        await presence[Symbol.asyncDispose]();
        throw error;
      });
    return { server: server.unref(), presence };
  }

  /** The job counts of the kind in the store. They lag up to one pass of the store's monitor. */
  stats(): Promise<JobCounts> {
    return this.#call(async (store) => {
      const [counts] = await store.queue.getQueueStats(this.#kind.queue);
      if (counts === undefined)
        throw new Error(
          `The store has no counts of the queue ${this.#kind.queue}.`,
        );
      return { waiting: counts.queuedCount, running: counts.activeCount };
    });
  }

  async #result(id: string, signal: AbortSignal | undefined): Promise<Output> {
    const stop =
      signal === undefined
        ? this.#disposed.signal
        : AbortSignal.any([this.#disposed.signal, signal]);
    stop.throwIfAborted();
    return this.#call((store) => this.#output(store, id, stop));
  }

  // Whether the job holds the output that the owner completed it with (ADR
  // 0012). The pool does not check the output itself: a sender and an owner of
  // one revision run the same code (ADR 0014).
  #isCompletion(output: unknown): output is { output: Output } {
    return typeof output === 'object' && output !== null && 'output' in output;
  }

  async #output(
    store: Store<Input, Output>,
    id: string,
    stop: AbortSignal,
  ): Promise<Output> {
    const wake = this.#wake(id);
    try {
      for (;;) {
        const heard = wake.heard;
        const [job] = await store.queue.findJobs(this.#kind.queue, { id });
        if (job === undefined) throw new JobNotFoundError(id);
        if (job.state === 'completed') {
          if (!this.#isCompletion(job.output))
            throw new TypeError(
              'The job completed with no output: no owner ran it.',
            );
          return job.output.output;
        }
        if (job.state === 'failed') {
          const { name, message } = failureFromOutput(job.output);
          throw new JobFailedError(
            id,
            errorCodec.decode({
              name,
              message,
              // The store has no stack, and one made here would blame this file.
              stack: undefined,
              fields: {},
            }),
          );
        }
        if (job.state === 'cancelled') throw new JobCancelledError(id);
        // A job that still waits never runs once its revision is deprecated
        // (ADR 0022). Otherwise it tells the owners again, so an owner learns
        // of it after a lost wake.
        if (job.state !== 'active') {
          await this.#refuseDeprecated(store);
          store.tell(newJobChannel(this.#kind), String(this.#kind.revision));
        }
        if (wake.heard === heard) await this.#next(wake, stop);
      }
    } finally {
      if (--wake.waits === 0) this.#wakes.delete(id);
    }
  }

  async #refuseDeprecated(store: Store<Input, Output>): Promise<void> {
    const deprecated = await store.deprecation();
    if (deprecated !== undefined) throw deprecated;
  }

  // The wake of the job, with one more wait on it.
  #wake(id: string): Wake {
    const found = this.#wakes.get(id);
    if (found !== undefined) {
      found.waits++;
      return found;
    }
    const wake = { cond: new Cond(), waits: 1, heard: 0 };
    this.#wakes.set(id, wake);
    return wake;
  }

  async #next(wake: Wake, stop: AbortSignal): Promise<void> {
    const done = new AbortController();
    const signal = AbortSignal.any([stop, done.signal]);
    try {
      await Promise.race([
        wake.cond.wait({ signal }),
        delay(BACKSTOP, { clock: this.#clock, signal }),
      ]);
    } finally {
      done.abort();
    }
  }

  // A shared job is a leave: the store does not change, and the job runs for
  // the others. Any other job is cancelled in the store, which drops a job
  // that waits; the owner kills the worker of a running job at its next
  // touch (ADR 0020).
  #cancel(id: string): Promise<void> {
    return this.#call((store) => this.#drop(store, id));
  }

  async #drop(store: Store<Input, Output>, id: string): Promise<void> {
    if (this.#kind.policy === 'exclusive') return;
    await store.queue.cancel(this.#kind.queue, id);
  }

  // The job of the key that the store keeps, the newest that has not
  // settled, or null when it settled after the send met it.
  async #shared(
    store: Store<Input, Output>,
    key: string,
  ): Promise<string | null> {
    const jobs = await store.queue.findJobs(this.#kind.queue, { key });
    const [newest] = jobs
      .filter(
        ({ state }) =>
          state === 'created' || state === 'retry' || state === 'active',
      )
      .toSorted((a, b) => b.createdOn.getTime() - a.createdOn.getTime());
    return newest?.id ?? null;
  }

  /**
   * Ends each wait of a result with DisposedError, cancels the jobs of the
   * runs that wait, and closes the store once each send of a run and each
   * call of the store ended. A disposal that runs again or at the same time
   * waits for the same end.
   */
  async [Symbol.asyncDispose](): Promise<void> {
    if (!this.#disposed.signal.aborted) {
      // The abort ends the runs, which leave the set, so their sends are read
      // first.
      const runs = [...this.#runs];
      this.#disposed.abort(new DisposedError());
      this.#close(runs).then(
        () => this.#closed.resolve(),
        (error: unknown) => this.#closed.reject(error),
      );
    }
    await this.#closed.wait();
  }

  async #close(runs: readonly Future<JobHandle<Output>>[]): Promise<void> {
    try {
      // A run has its job only once its send succeeded, so a run whose send
      // failed has none.
      const [sends] = await Promise.all([
        Promise.allSettled(runs.map((run) => run.wait())),
        this.#calls.wait({ signal: undefined }),
      ]);
      for (const sent of sends)
        if (sent.status === 'fulfilled')
          await this.#drop(this.#store, sent.value.id);
    } finally {
      // The owner hears each closed connection as a caller that is gone.
      for (const socket of this.#owners) socket.destroy();
      const callers = this.#callers;
      if (callers.kind === 'served') {
        const [pipe] = await Promise.allSettled([callers.pipe.wait()]);
        if (pipe.status === 'fulfilled') {
          await pipe.value.server.close();
          await pipe.value.presence[Symbol.asyncDispose]();
        }
      }
      await this.#store[Symbol.asyncDispose]();
    }
  }
}

/** The pipe of a Pool's runs, and the presence that tells the owners of it. */
interface CallerPipe {
  readonly server: PipeServer;
  readonly presence: AsyncDisposable;
}

/**
 * Whether a Pool serves its pipe: never for an exclusive kind; for a standard
 * kind, from its first call, and again from the next call after a failure.
 */
type Callers =
  | { kind: 'none' }
  | { kind: 'unserved' }
  | { kind: 'served'; pipe: Future<CallerPipe> };

/** The key of an input: the SHA-256 of its JSON (ADR 0014). */
function sha256(input: unknown): string {
  return hash('sha256', JSON.stringify(input), 'hex');
}
