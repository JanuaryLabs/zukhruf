import type { Readable } from 'node:stream';

import { IdleHandle, RefCount } from '@zukhruf/async';
import {
  type CancelOptions,
  ClientDisposedError,
  type Container,
  ContainerNotFoundError,
  ContainerRunningError,
  type Docker,
  DockerEngineError,
  type RequestOptions,
} from '@zukhruf/docker';

import { DockerLeaseWarning } from './docker-lease-warning.ts';
import type { DockerLease } from './docker-lease.ts';
import {
  HELD_BY_EXEC,
  LEASE_LABEL,
  type LeaseContainer,
  listedExecs,
  startLeaseContainer,
} from './lease-container.ts';
import { NameTakenError } from './name-taken-error.ts';

export interface DockerLeasesOptions {
  /** The client of the engine. The caller owns it; its disposal ends each lease. */
  docker: Docker;
  /** An image on the engine with `sh`, `cat`, `head`, `timeout` and `mkfifo`. The package never pulls it. */
  image: string;
  /** The labels of each lease, so that others can find it. */
  labels?: Readonly<Record<string, string>>;
}

/** What the container of a name is. A `dead` one runs and its owner does not live, so nothing ends it. */
type LeaseState = 'living' | 'dead' | 'ended';

/** Gives leases on one Docker engine. */
export class DockerLeases {
  readonly #docker: Docker;
  readonly #image: string;
  readonly #labels: Readonly<Record<string, string>>;

  constructor({ docker, image, labels = {} }: DockerLeasesOptions) {
    this.#docker = docker;
    this.#image = image;
    this.#labels = labels;
  }

  /** A lease with no name: it tells others that this process lives. */
  async hold(options: CancelOptions = {}): Promise<DockerLease> {
    using _waiting = waits.hold();
    this.#removeLeft();
    return (await this.#start(options)).lease();
  }

  /** Waits until this process has the name. A name of a container that is no lease rejects with NameTakenError. */
  async acquire(
    name: string,
    options: CancelOptions = {},
  ): Promise<DockerLease> {
    using _waiting = waits.hold();
    this.#removeLeft();
    for (;;) {
      const lease = await this.#claim(name, options, () =>
        this.#free(name, options, { wait: true }),
      );
      if (lease !== undefined) return lease;
    }
  }

  /** Undefined at once when another process has the name. */
  async tryAcquire(
    name: string,
    options: CancelOptions = {},
  ): Promise<DockerLease | undefined> {
    using _waiting = waits.hold();
    this.#removeLeft();
    const free = () => this.#free(name, options, { wait: false });
    return (await free()) ? await this.#claim(name, options, free) : undefined;
  }

  /** Whether a living owner has the name now. A name of a container that is no lease rejects with NameTakenError. */
  async isHeld(name: string, options: RequestOptions = {}): Promise<boolean> {
    const container = await this.#docker.containers.find(name, options);
    return (
      container !== undefined &&
      (await this.#state(container, name, options)) === 'living'
    );
  }

  /** Waits for the end of the lease that has the name now, and takes nothing. */
  async released(name: string, options: CancelOptions = {}): Promise<void> {
    this.#removeLeft();
    await this.#free(name, options, { wait: true });
  }

  /**
   * Starts a container and gives it the name. While another one has the name,
   * it asks `free` to make the name free, and tries again; undefined when
   * `free` gives false. When its own container ended before it had the name,
   * it starts another one.
   */
  async #claim(
    name: string,
    options: CancelOptions,
    free: () => Promise<boolean>,
  ): Promise<DockerLease | undefined> {
    for (;;) {
      const container = await this.#start(options);
      try {
        let claim = await container.claim(name, options);
        while (claim === 'taken') {
          if (!(await free())) {
            container.discard();
            return undefined;
          }
          claim = await container.claim(name, options);
        }
        if (claim === 'claimed') return container.lease(name);
      } catch (error) {
        container.discard();
        throw error;
      }
      container.discard();
    }
  }

  #start(options: CancelOptions): Promise<LeaseContainer> {
    return startLeaseContainer(
      {
        docker: this.#docker,
        image: this.#image,
        labels: this.#labels,
        discard: (container) => void this.#discard(container),
        keep: (container) => void leftOn(this.#docker).add(container),
      },
      options,
    );
  }

  /** Undefined when the container is gone or does not have the name any more. */
  async #state(
    container: Container,
    name: string,
    options: RequestOptions,
  ): Promise<LeaseState | undefined> {
    try {
      const inspected = await container.inspect(options);
      const { Config, Name, State } = inspected;
      // The engine also finds a container by the start of its id.
      if (Name !== `/${name}`) return undefined;
      const holder = Config?.Labels?.[LEASE_LABEL];
      if (holder === undefined) throw new NameTakenError(name, container.id);
      if (State?.Running !== true) return 'ended';
      // The exec of an owner is on the engine before its container has the
      // name, and a restart of the engine forgets it and cuts the owner off (ADR 0005).
      const dead =
        holder === HELD_BY_EXEC && listedExecs(inspected)?.length === 0;
      return dead ? 'dead' : 'living';
    } catch (error) {
      if (error instanceof ContainerNotFoundError) return undefined;
      throw error;
    }
  }

  /**
   * Makes the name free, once its lease ended; with no `wait`, false when a
   * living owner has it. The events are open before each look, on one
   * connection, and only a look decides: an event, or the end of that
   * connection, tells that the last look is out of date. A wait that starts
   * after the look can reach the next life of the engine, where nothing ends
   * the lease of an owner that died meanwhile.
   */
  async #free(
    name: string,
    options: CancelOptions,
    { wait }: { wait: boolean },
  ): Promise<boolean> {
    const container = await this.#docker.containers.find(name, options);
    if (container === undefined) return true;
    let cut: Error | undefined;
    for (;;) {
      const events = wait
        ? await this.#docker.watch({
            filters: { container: [container.id], event: ['die', 'destroy'] },
            ...options,
          })
        : undefined;
      try {
        const state = await this.#state(container, name, options);
        if (state === undefined) return true;
        if (state !== 'living') {
          try {
            await container.remove({
              force: state === 'dead',
              v: true,
              ...options,
            });
          } catch (error) {
            // It runs again since the look, as after a restart of the engine.
            if (error instanceof ContainerRunningError) continue;
            throw error;
          }
          return true;
        }
        if (events === undefined) return false;
        // A restart of the engine cuts each owner. This one lives, so the
        // events ended for another reason, and they can end each time.
        if (cut !== undefined) throw cut;
        cut = await nextEvent(events, options);
      } finally {
        events?.destroy();
      }
    }
  }

  /** Removes a container that this process gave up or lost. Nobody waits for it, so a failure is a process warning. */
  async #discard(container: Container): Promise<void> {
    try {
      await container.remove({ force: true, v: true, ref: false });
    } catch (error) {
      if (error instanceof ClientDisposedError) return;
      leftOn(this.#docker).add(container);
      if (error instanceof DockerEngineError && !warned.has(container)) {
        warned.add(container);
        process.emitWarning(new DockerLeaseWarning(error, container.id));
      }
    }
  }

  /** Not awaited: a removal that takes long never holds a lock back. */
  #removeLeft(): void {
    const left = leftOn(this.#docker);
    const containers = [...left];
    left.clear();
    for (const container of containers) void this.#discard(container);
  }
}

/** Waits for an event of the container. The error tells why none can come any more. */
async function nextEvent(
  events: Readable,
  { signal }: CancelOptions,
): Promise<Error | undefined> {
  let cause: unknown;
  try {
    const read: AsyncIterable<unknown> = events;
    for await (const event of read) {
      if (typeof event === 'object' && event !== null && 'Action' in event)
        return undefined;
      cause = event;
      break;
    }
  } catch (error) {
    signal?.throwIfAborted();
    cause = error;
  }
  return new Error(
    'The events of the engine ended while the owner of the lease lives, so this call cannot learn of its end.',
    { cause },
  );
}

/** The containers whose removal the engine refused and that a warning named, so each has one warning. */
const warned = new WeakSet<Container>();

/**
 * The containers that this process gave up while the engine of a client was
 * out of reach. The next call on that client removes them, also of another
 * DockerLeases: a caller can make one for each lease.
 */
const leftovers = new WeakMap<Docker, Set<Container>>();

function leftOn(docker: Docker): Set<Container> {
  return leftovers.getOrInsertComputed(docker, () => new Set());
}

/**
 * Keeps the process running while a call waits: the connection of a lease
 * never does (ADR 0004), and the first byte comes on that connection.
 */
const waits = new RefCount(new IdleHandle());
