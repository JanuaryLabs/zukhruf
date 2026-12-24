import { Backoff, type Clock, Future, Latch, delay } from '@zukhruf/async';

import type { Eviction } from './eviction.ts';
import type { PoolStats } from './pool-stats.ts';
import type { Sizing } from './sizing.ts';
import type { Startup } from './startup.ts';
import type { Worker } from './worker.ts';

// The back-off before an eager pool starts a worker again after an early
// exit, as Kubernetes restarts a container in CrashLoopBackOff (tuned by
// KEP-4603): 1 s, doubled for each early exit in a row, up to 60 s. A worker
// whose warm-up fails exits early too (ADR 0010). A job whose worker cannot
// serve now waits it too (ADR 0029).
export const backoff = new Backoff({
  initial: 1_000,
  multiplier: 2,
  max: 60_000,
  jitter: { kind: 'none' },
});

// A worker that ran this long ends the back-off.
const backoffReset = 600_000;

// What a slot holds: nothing, a worker that starts, a worker that is ready
// since a time, a worker that ended and waits to be closed, a worker that the
// pool stopped on purpose and that waits to be closed, or a back-off before
// its next worker starts. A ready worker has the controller of its
// idle wait, and a back-off the controller of its wait: each wait is live
// while its controller is not aborted.
interface Ready<T> {
  readonly kind: 'ready';
  readonly worker: T;
  readonly since: number;
  readonly idle: AbortController;
}

type State<T> =
  | { readonly kind: 'empty' }
  | {
      readonly kind: 'starting';
      readonly outcome: Future<T>;
    }
  | Ready<T>
  | { readonly kind: 'lost'; readonly worker: T; readonly since: number }
  | { readonly kind: 'stopped'; readonly worker: T; readonly since: number }
  | { readonly kind: 'backoff'; readonly wait: AbortController };

export interface Slot<T> {
  readonly index: number;
  state: State<T>;
  // Workers in a row that exited before they ran 10 minutes.
  early: number;
}

// The slots of a pool and the workers in them. The sizing decides how many
// slots run, the startup when their workers start, and the eviction when an
// idle worker closes. A job takes the lowest slot with an idle worker first.
// A worker that exits is replaced when a job next needs its slot, or sooner
// when the startup is eager and the worker was idle: at once when it ran 10
// minutes, after a back-off when it exited early or its warm-up failed. A
// worker that the host kills because it hangs exits early too, but a worker
// that the host stops because its job ended is no exit: an eager startup
// replaces it at once, as Erlang's supervisor and systemd count no stop of
// their own. The disposal stops every worker. Who queues the jobs, and how
// many at a time, is the host's: resized tells it when the sizing changes how
// many slots run.
export class Slots<
  T extends Worker<never, unknown>,
> implements AsyncDisposable {
  readonly #create: () => T;
  readonly #startup: Startup;
  readonly #sizing: Sizing;
  readonly #eviction: Eviction;
  readonly #resized: (current: number) => void;
  readonly #slots: Slot<T>[];
  readonly #lent = new Set<Slot<T>>();
  readonly #workers = new Set<T>();
  readonly #stopped = new AbortController();
  readonly #started: Future<void>;
  readonly #clock: Clock;
  // How many slots run, and since when.
  #current: number;
  #since: number;

  constructor(options: {
    size: Sizing;
    startup: Startup;
    eviction: Eviction;
    create: () => T;
    clock: Clock;
    resized: (current: number) => void;
  }) {
    this.#clock = options.clock;
    this.#since = this.#clock.performance.now();
    this.#create = options.create;
    this.#startup = options.startup;
    this.#sizing = options.size;
    this.#eviction = options.eviction;
    this.#resized = options.resized;
    this.#current = this.#sizing.current;
    this.#slots = Array.from({ length: this.#sizing.ceiling }, (_, index) => ({
      index,
      state: { kind: 'empty' },
      early: 0,
    }));
    const outcomes = options.startup.eager
      ? this.#running().map((slot) => this.#spawn(slot))
      : [];
    this.#started = Future.run(async () => {
      await Promise.all(outcomes.map((outcome) => outcome.wait()));
    });
  }

  // Aborted when the slots are disposed.
  get stopped(): AbortSignal {
    return this.#stopped.signal;
  }

  // Settles when the workers the startup starts with the slots are ready, and
  // rejects when one of them fails to start.
  ready(): Promise<void> {
    return this.#started.wait();
  }

  // The stats, given how many jobs wait in the host's queue.
  stats(queued: number): PoolStats {
    const stats = { starting: 0, idle: 0, lent: 0, waiting: queued };
    for (const slot of this.#slots) {
      const lent = this.#lent.has(slot);
      if (slot.state.kind === 'starting') {
        stats.starting++;
        if (lent) stats.waiting++;
      } else if (slot.state.kind === 'ready') {
        if (lent) stats.lent++;
        else stats.idle++;
      }
    }
    return stats;
  }

  // Lends a slot to a job, the lowest of its kind: an idle worker, else a
  // worker that starts, else an empty slot or one whose worker ended, else a
  // back-off. Jobs stay on the low slots, so the high ones stay idle until
  // their eviction lets them go. This is the reason Commons Pool lends the
  // object returned last (POOL-86) and Go's database/sql reuses the connection
  // idle for the shortest time (sql.go:1336-1341). The host lends a slot only
  // while fewer jobs than the slots that run have one.
  lend(): Slot<T> {
    const free = this.#running().filter((slot) => !this.#lent.has(slot));
    const slot =
      free.find(({ state }) => state.kind === 'ready') ??
      free.find(({ state }) => state.kind === 'starting') ??
      free.find(
        ({ state }) => state.kind === 'empty' || state.kind === 'lost',
      ) ??
      free.find(({ state }) => state.kind === 'backoff');
    if (slot === undefined)
      throw new Error('No slot is free: each slot that runs has a job.');
    this.#lent.add(slot);
    // A job takes the worker before its eviction lets it go.
    if (slot.state.kind === 'ready') slot.state.idle.abort();
    return slot;
  }

  // The ready worker of a lent slot, started first when it has none.
  async borrow(slot: Slot<T>): Promise<T> {
    const state = slot.state;
    if (state.kind === 'ready') return state.worker;
    if (state.kind === 'lost' || state.kind === 'stopped') {
      this.#enter(slot, { kind: 'empty' });
      void this.#close(state.worker);
    }
    // A job does not wait out a back-off: its worker starts now, and the start
    // ends the wait of the back-off.
    const worker = await (
      state.kind === 'starting' ? state.outcome : this.#spawn(slot)
    ).wait();
    const now = slot.state;
    if (now.kind === 'ready' && now.worker === worker) return worker;
    // The worker exited between its start and this borrow.
    return this.borrow(slot);
  }

  // Kills the worker of a lent slot because it hangs: no job may borrow it any
  // more, and its exit is an exit of the slot.
  kill(slot: Slot<T>, worker: T): void {
    worker.kill();
    const state = slot.state;
    if (state.kind === 'ready' && state.worker === worker)
      this.#enter(slot, { kind: 'lost', worker, since: state.since });
  }

  // Kills the worker of a lent slot because nobody needs its run any more: no
  // job may borrow it, and its exit is no exit of the slot.
  stop(slot: Slot<T>, worker: T): void {
    worker.kill();
    const state = slot.state;
    if (state.kind === 'ready' && state.worker === worker)
      this.#enter(slot, { kind: 'stopped', worker, since: state.since });
  }

  // A job measures how many workers pay only if, since it started, the pool
  // ran the same number of workers and each was ready, and another job waited
  // when it finished.
  record(started: number, waited: boolean): void {
    const steady = this.#steady();
    this.#sizing.record({
      started,
      finished: this.#clock.performance.now(),
      measurable: steady !== undefined && started >= steady && waited,
    });
    for (const slot of this.#slots.slice(this.#sizing.kept)) this.#retire(slot);
    if (this.#sizing.current === this.#current) return;
    this.#current = this.#sizing.current;
    this.#resized(this.#current);
    this.#since = this.#clock.performance.now();
    // An idle worker waits for its eviction only while the pool runs its slot.
    for (const slot of this.#slots.slice(0, this.#sizing.kept)) {
      const state = slot.state;
      if (
        state.kind === 'ready' &&
        !this.#lent.has(slot) &&
        state.idle.signal.aborted === slot.index < this.#sizing.current
      )
        this.#rest(slot, state.worker, state.since);
    }
    for (const slot of this.#running())
      if (slot.state.kind === 'empty') this.#spawn(slot);
  }

  // The job of a lent slot ended.
  release(slot: Slot<T>): void {
    this.#lent.delete(slot);
    const state = slot.state;
    if (slot.index >= this.#sizing.kept) this.#retire(slot);
    else if (state.kind === 'ready')
      this.#rest(slot, state.worker, state.since);
    else if (state.kind === 'lost')
      this.#replace(slot, state.worker, state.since);
    else if (state.kind === 'stopped')
      this.#renew(slot, state.worker, state.since);
  }

  #running(): Slot<T>[] {
    return this.#slots.slice(0, this.#sizing.current);
  }

  // Since when every slot the pool runs has had a ready worker, if they have.
  #steady(): number | undefined {
    let since = this.#since;
    for (const { state } of this.#running()) {
      if (state.kind !== 'ready') return undefined;
      since = Math.max(since, state.since);
    }
    return since;
  }

  #spawn(slot: Slot<T>): Future<T> {
    const turn = new Latch();
    const outcome: Future<T> = Future.run(async () => {
      let worker: T;
      try {
        await this.#startup.turn(turn.wait());
        this.#stopped.signal.throwIfAborted();
        worker = this.#create();
        this.#workers.add(worker);
        try {
          await worker.ready?.();
        } catch (error) {
          worker.kill();
          await this.#close(worker);
          throw error;
        }
      } catch (reason) {
        if (slot.state.kind === 'starting' && slot.state.outcome === outcome) {
          this.#enter(slot, { kind: 'empty' });
          // A failed warm-up is an early exit, whoever started the worker,
          // as HikariCP tries a failed create again (ADR 0010).
          if (this.#startup.eager && !this.#stopped.signal.aborted) {
            slot.early++;
            this.#restart(slot);
          }
        }
        throw reason;
      } finally {
        turn.open();
      }
      if (slot.state.kind === 'starting' && slot.state.outcome === outcome)
        this.#rest(slot, worker, this.#clock.performance.now());
      void worker.exited().then(() => this.#ended(slot, worker));
      return worker;
    });
    this.#enter(slot, { kind: 'starting', outcome });
    return outcome;
  }

  // Every change of a slot's state comes here, so a ready worker that leaves
  // its slot ends its idle wait, and a slot that leaves its back-off ends the
  // wait of the back-off.
  #enter(slot: Slot<T>, next: State<T>): void {
    const state = slot.state;
    if (state.kind === 'ready') state.idle.abort();
    else if (state.kind === 'backoff') state.wait.abort();
    slot.state = next;
  }

  // A worker becomes idle in a slot. Its eviction may let it go only while
  // no job has it and the pool runs its slot: a slot the sizing keeps but does
  // not run has the worker the sizing tries (ADR 0002).
  #rest(slot: Slot<T>, worker: T, since: number): void {
    const state: Ready<T> = {
      kind: 'ready',
      worker,
      since,
      idle: new AbortController(),
    };
    this.#enter(slot, state);
    if (this.#lent.has(slot) || slot.index >= this.#sizing.current) {
      state.idle.abort();
      return;
    }
    this.#eviction.idle(
      AbortSignal.any([state.idle.signal, this.#stopped.signal]),
      () => this.#evict(slot, state),
      this.#clock,
    );
  }

  // Closes an idle worker that its eviction let go. The slot is empty before
  // the worker closes, so its exit starts no back-off and no replacement. A
  // worker that ran 10 minutes ends the back-off, as at an exit.
  #evict(slot: Slot<T>, state: Ready<T>): void {
    if (
      slot.state !== state ||
      this.#lent.has(slot) ||
      slot.index >= this.#sizing.current ||
      this.#stopped.signal.aborted
    )
      return;
    if (this.#clock.performance.now() - state.since >= backoffReset)
      slot.early = 0;
    this.#retire(slot);
  }

  #ended(slot: Slot<T>, worker: T): void {
    const state = slot.state;
    if (
      (state.kind !== 'ready' && state.kind !== 'lost') ||
      state.worker !== worker
    )
      return;
    this.#enter(slot, { kind: 'lost', worker, since: state.since });
    if (!this.#lent.has(slot)) this.#replace(slot, worker, state.since);
  }

  // An eager pool closes the worker of a lost slot that no job has, and
  // starts the next one.
  #replace(slot: Slot<T>, worker: T, since: number): void {
    if (this.#stopped.signal.aborted || !this.#startup.eager) return;
    this.#enter(slot, { kind: 'empty' });
    void this.#close(worker);
    slot.early =
      this.#clock.performance.now() - since < backoffReset ? slot.early + 1 : 0;
    this.#restart(slot);
  }

  // Closes the worker that the pool stopped in a slot. An eager pool starts
  // the next one at once: the stop was the pool's own, so it counts no early
  // exit, and only a worker that ran 10 minutes ends the back-off, as an
  // eviction does.
  #renew(slot: Slot<T>, worker: T, since: number): void {
    this.#enter(slot, { kind: 'empty' });
    void this.#close(worker);
    if (this.#clock.performance.now() - since >= backoffReset) slot.early = 0;
    if (
      this.#startup.eager &&
      !this.#stopped.signal.aborted &&
      slot.index < this.#sizing.current
    )
      this.#spawn(slot);
  }

  // Starts the next worker of an empty slot that the pool runs: at once when
  // no early exit came before, else after the back-off. A job that takes the
  // slot, the sizing that stops keeping it, or the disposal ends the wait.
  #restart(slot: Slot<T>): void {
    if (slot.index >= this.#sizing.current) return;
    if (slot.early === 0) {
      this.#spawn(slot);
      return;
    }
    const state = { kind: 'backoff', wait: new AbortController() } as const;
    this.#enter(slot, state);
    const ended = AbortSignal.any([state.wait.signal, this.#stopped.signal]);
    delay(backoff.duration(slot.early - 1), {
      clock: this.#clock,
      signal: ended,
    }).then(
      () => {
        if (slot.state !== state) return;
        this.#enter(slot, { kind: 'empty' });
        if (slot.index < this.#sizing.current) this.#spawn(slot);
      },
      (error: unknown) => {
        // The rejection of the wait is the end of the back-off.
        if (error !== ended.reason) throw error;
      },
    );
  }

  // Closes the worker of a slot the pool no longer keeps, once its job ends.
  #retire(slot: Slot<T>): void {
    if (this.#lent.has(slot)) return;
    const state = slot.state;
    this.#enter(slot, { kind: 'empty' });
    if (
      state.kind === 'ready' ||
      state.kind === 'lost' ||
      state.kind === 'stopped'
    )
      void this.#close(state.worker);
    else if (state.kind === 'starting')
      // A start that fails closes its own worker, and its failure stays in
      // the outcome for the job or the startup that waits for it (ADR 0010),
      // so only a started worker is left to close.
      void Promise.allSettled([state.outcome.wait()]).then(async ([start]) => {
        if (start.status === 'fulfilled') await this.#close(start.value);
      });
  }

  async #close(worker: T): Promise<void> {
    await worker.close();
    this.#workers.delete(worker);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    // The stop also ends the wait of each back-off.
    this.#stopped.abort();
    for (const worker of this.#workers) worker.kill();
    await Promise.all([...this.#workers].map((worker) => worker.close()));
  }
}
