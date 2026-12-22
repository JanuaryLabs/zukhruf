import { type Clock, delay, timeout } from '@zukhruf/async';
import {
  type CancelOptions,
  ClientDisposedError,
  ConnectionFailedError,
  type Docker,
  NameConflictError,
} from '@zukhruf/docker';
import { type DockerLease, DockerLeases } from '@zukhruf/docker-lease';
import { FencingToken } from '@zukhruf/fencing';
import { LeaseController } from '@zukhruf/lease';

import type { LockHandle } from '../../mutex/lease.ts';
import type { AcquireOptions, LockStore } from '../../mutex/lock-store.ts';
import { InProcessTurns } from '../../shared/in-process-turns.ts';
import { keyDigest } from '../../shared/key-digest.ts';
import { DockerEngineStoreWarning } from './docker-engine-store-warning.ts';

export interface DockerEngineStoreOptions {
  /** The client of the engine. The caller owns it; its disposal ends each attach, so each held key is lost. */
  docker: Docker;
  /** The image of each claim. It must be on the engine and have `sh`, `cat`, `head` and `timeout` on its `PATH`; the store never pulls it. */
  image: string;
  /** The first part of each name and the value of the label `zukhruf.mutex.namespace`. Stores with one namespace on one engine share their locks. */
  namespace: string;
  /**
   * Milliseconds between two heartbeats of a holder, and the time limit of
   * each heartbeat: the longest time that a holder can work after its claim
   * ended, before its signal aborts.
   */
  heartbeatInterval: number;
  /** Labels on each claim and each rung, so that a cleanup can find them. The labels `zukhruf.mutex.*` of the store replace labels with the same names. */
  labels?: Readonly<Record<string, string>>;
  /** The clock of the heartbeat: `globalThis` in production, a fake clock in a test. */
  clock: Clock;
}

const namespaceLabel = 'zukhruf.mutex.namespace';
const keyLabel = 'zukhruf.mutex.key';
const tokenLabel = 'zukhruf.mutex.token';

/** The states of a claim whose holder can live, so no other caller can take the key. */
const holdingStates = new Set(['running', 'paused', 'restarting']);

/**
 * Holds a key as a lease of `@zukhruf/docker-lease` on one Docker engine: the
 * claim, a container that has the name of the key and lives as long as its
 * holder. Every process on every machine that reaches the engine shares the
 * locks.
 *
 * Callers in this process first line up in a queue in memory, so one process
 * waits with at most one claim for each key, in the order of the calls.
 */
export class DockerEngineStore implements LockStore {
  readonly #turns = new InProcessTurns();
  readonly #options: DockerEngineStoreOptions;

  constructor(options: DockerEngineStoreOptions) {
    this.#options = options;
  }

  acquire(key: string, options?: AcquireOptions): Promise<LockHandle> {
    return this.#turns.acquire(key, options, async () => {
      const signal = options?.signal;
      const leases = this.#leases(key);
      const cancel: CancelOptions = signal === undefined ? {} : { signal };
      for (;;) {
        const lease = await leases.acquire(this.#claimName(key), cancel);
        const handle = await new Claim(lease, key, this.#options).hold();
        if (handle !== undefined) return handle;
      }
    });
  }

  tryAcquire(key: string): Promise<LockHandle | undefined> {
    return this.#turns.tryAcquire(key, async () => {
      const lease = await this.#leases(key).tryAcquire(this.#claimName(key));
      return lease && new Claim(lease, key, this.#options).hold();
    });
  }

  /** Reads the state of the claim, and never creates a container or mints a token. */
  async isHeld(key: string): Promise<boolean> {
    const claim = await this.#options.docker.containers.inspect(
      this.#claimName(key),
    );
    return holdingStates.has(claim?.State?.Status ?? '');
  }

  #claimName(key: string): string {
    return `${this.#options.namespace}-${digestOf(key)}`;
  }

  /** The leases of one key: the labels of a claim name its key. */
  #leases(key: string): DockerLeases {
    const { docker, image, namespace, labels } = this.#options;
    return new DockerLeases({
      docker,
      image,
      labels: { ...labels, [namespaceLabel]: namespace, [keyLabel]: key },
    });
  }
}

/** The key digest in hexadecimal. */
function digestOf(key: string): string {
  return keyDigest(key).toHex();
}

/**
 * The microseconds since 1970 of a time that the engine wrote: RFC 3339 with
 * the offset of the time zone of the engine and 0 to 9 digits of a fraction
 * of a second.
 */
function microsecondsOf(time: string | undefined): bigint {
  const parts =
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/.exec(
      time ?? '',
    );
  const milliseconds =
    parts === null ? NaN : Date.parse(`${parts[1]}${parts[3]}`);
  if (parts === null || Number.isNaN(milliseconds)) {
    throw new Error(
      `The engine gave the SystemTime ${JSON.stringify(time)}, which is not an RFC 3339 time.`,
    );
  }
  const fraction = (parts[2] ?? '').padEnd(6, '0').slice(0, 6);
  return BigInt(milliseconds) * 1000n + BigInt(fraction);
}

/** A lease that has the name of the key: it mints and confirms, then holds with a heartbeat. */
class Claim {
  readonly #lease: DockerLease;
  readonly #key: string;
  readonly #options: DockerEngineStoreOptions;
  readonly #controller: LeaseController;
  /** Aborts when the store stops holding: a release, or a lost claim. */
  readonly #done = new AbortController();

  constructor(
    lease: DockerLease,
    key: string,
    options: DockerEngineStoreOptions,
  ) {
    this.#lease = lease;
    this.#key = key;
    this.#options = options;
    this.#controller = new LeaseController(key);
  }

  /** The handle of the key, or undefined when the claim ended during the mint. */
  async hold(): Promise<LockHandle | undefined> {
    const { signal } = this.#lease;
    let token: FencingToken;
    let state: string | undefined;
    try {
      token = await this.#mint();
      state = await this.#state();
    } catch (error) {
      void this.#removeLost();
      throw error;
    }
    if (state !== 'running' || signal.aborted) {
      void this.#removeLost();
      return undefined;
    }
    // The lease names its container in a LeaseLostError; the holder gets the key and the cause.
    signal.addEventListener(
      'abort',
      () =>
        this.#lose(
          Error.isError(signal.reason) ? signal.reason.cause : signal.reason,
        ),
      { once: true },
    );
    void this.#beat();
    return {
      token,
      signal: this.#controller.signal,
      [Symbol.asyncDispose]: () => this.#release(),
    };
  }

  /** The state of the claim on the engine, or undefined when it is gone. */
  async #state(cancel: CancelOptions = {}): Promise<string | undefined> {
    const claim = await this.#options.docker.containers.inspect(
      this.#lease.id,
      cancel,
    );
    return claim?.State?.Status;
  }

  /**
   * Creates the rung at the higher of the engine time and the highest rung of
   * the ladder of the key + 1, climbs on a taken name, then removes the rungs
   * that it read. A rung goes only after a higher one exists, so a list always
   * finds the highest rung. The engine time is read once the claim has its
   * name: the container of a waiter is older than the grant of the holder
   * before it, so its Created time can be too.
   */
  async #mint(): Promise<FencingToken> {
    const { docker, namespace, labels } = this.#options;
    const digest = digestOf(this.#key);
    const prefix = `${namespace}-${digest}-token-`;
    const [{ SystemTime }, rungs] = await Promise.all([
      docker.info(),
      docker.volumes.list({
        filters: {
          label: [`${namespaceLabel}=${namespace}`, `${tokenLabel}=${digest}`],
        },
      }),
    ]);
    let rung = microsecondsOf(SystemTime);
    for (const { Name } of rungs) {
      if (!Name.startsWith(prefix)) continue;
      const number = Number(Name.slice(prefix.length));
      if (Number.isSafeInteger(number) && BigInt(number) >= rung) {
        rung = BigInt(number) + 1n;
      }
    }
    for (;;) {
      try {
        await docker.volumes.create({
          Name: `${prefix}${rung}`,
          Labels: {
            ...labels,
            [namespaceLabel]: namespace,
            [tokenLabel]: digest,
          },
        });
        break;
      } catch (error) {
        if (!(error instanceof NameConflictError)) throw error;
      }
      rung += 1n;
    }
    for (const { Name } of rungs) {
      await (await docker.volumes.find(Name))?.remove();
    }
    return new FencingToken(rung);
  }

  /** Inspects the claim each interval. A claim that is gone or does not run, or a failed or late answer, loses the lease. */
  async #beat(): Promise<void> {
    const { heartbeatInterval: interval, clock } = this.#options;
    const done = this.#done.signal;
    try {
      for (;;) {
        await delay(interval, { clock, signal: done });
        using limit = timeout(interval, { clock });
        const state = await this.#state({
          signal: AbortSignal.any([done, limit.signal]),
        });
        if (state !== 'running') {
          throw new Error(
            state === undefined
              ? 'The claim is gone.'
              : `The claim is ${state}.`,
          );
        }
      }
    } catch (cause) {
      if (!done.aborted) this.#lose(cause);
    }
  }

  /** Another caller can have the key now. A claim that still runs is removed, so that waiters do not wait for it. */
  #lose(cause: unknown): void {
    if (this.#done.signal.aborted) return;
    this.#done.abort();
    this.#controller.lose(cause);
    // Nobody waits for this removal: an engine that stopped answering may never answer it.
    void this.#removeLost();
  }

  /**
   * An engine out of reach, or a client disposed meanwhile, leaves the claim
   * to the end of its attach. Nobody is left to tell of another failure, so
   * it is a process warning.
   */
  async #removeLost(): Promise<void> {
    try {
      await this.#lease[Symbol.asyncDispose]();
    } catch (error) {
      if (
        error instanceof ConnectionFailedError ||
        error instanceof ClientDisposedError
      ) {
        return;
      }
      process.emitWarning(
        new DockerEngineStoreWarning(error, {
          key: this.#key,
          container: this.#lease.id,
        }),
      );
    }
  }

  async #release(): Promise<void> {
    if (this.#done.signal.aborted) return;
    this.#done.abort();
    try {
      await this.#lease[Symbol.asyncDispose]();
    } catch (cause) {
      this.#controller.lose(cause);
      return;
    }
    this.#controller.end();
  }
}
