import { RefCount } from '@zukhruf/async';
import {
  type CancelOptions,
  type Container,
  ContainerNotFoundError,
  type Docker,
} from '@zukhruf/docker';

import type { DockerLease } from './docker-lease.ts';
import {
  LEASE_LABEL,
  type LeaseContainer,
  startLeaseContainer,
} from './lease-container.ts';
import { NameTakenError } from './name-taken-error.ts';

export interface DockerLeasesOptions {
  /** The client of the engine. The caller owns it; its disposal ends each lease. */
  docker: Docker;
  /** An image on the engine with `sh`, `cat`, `head` and `timeout`. The package never pulls it. */
  image: string;
  /** The labels of each lease, so that others can find it. */
  labels?: Readonly<Record<string, string>>;
}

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
    return (await this.#start(options)).lease();
  }

  /** Waits until this process has the name. A name of a container that is no lease rejects with NameTakenError. */
  async acquire(
    name: string,
    options: CancelOptions = {},
  ): Promise<DockerLease> {
    using _waiting = waits.hold();
    for (;;) {
      const lease = await this.#claim(name, options, () =>
        this.released(name, options),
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
    const owner = await this.#owner(name, options);
    if (owner?.running === true) return undefined;
    if (owner !== undefined) await this.released(name, options);
    return await this.#claim(name, options);
  }

  /** Waits for the end of the lease that has the name now, and takes nothing. */
  async released(name: string, options: CancelOptions = {}): Promise<void> {
    const owner = await this.#owner(name, options);
    if (owner === undefined) return;
    try {
      await owner.container.wait({ condition: 'not-running', ...options });
    } catch (error) {
      if (error instanceof ContainerNotFoundError) return;
      throw error;
    }
    await owner.container.remove({ v: true, ...options });
  }

  /**
   * Starts a container and gives it the name. While another one has the name,
   * it calls `wait` and tries again; with no `wait`, it gives undefined. When
   * its own container ended before it had the name, it starts another one.
   */
  async #claim(
    name: string,
    options: CancelOptions,
    wait?: () => Promise<void>,
  ): Promise<DockerLease | undefined> {
    for (;;) {
      const container = await this.#start(options);
      let claim;
      try {
        claim = await container.claim(name, options);
        while (claim === 'taken' && wait !== undefined) {
          await wait();
          claim = await container.claim(name, options);
        }
      } catch (error) {
        container.abandon();
        throw error;
      }
      if (claim === 'claimed') return container.lease(name);
      await container[Symbol.asyncDispose]();
      if (claim === 'taken') return undefined;
    }
  }

  #start(options: CancelOptions): Promise<LeaseContainer> {
    return startLeaseContainer(
      { docker: this.#docker, image: this.#image, labels: this.#labels },
      options,
    );
  }

  async #owner(
    name: string,
    options: CancelOptions,
  ): Promise<{ container: Container; running: boolean } | undefined> {
    const container = await this.#docker.containers.find(name, options);
    if (container === undefined) return undefined;
    try {
      const { Config, Name, State } = await container.inspect(options);
      // The engine also finds a container by the start of its id.
      if (Name !== `/${name}`) return undefined;
      if (Config?.Labels?.[LEASE_LABEL] === undefined)
        throw new NameTakenError(name, container.id);
      return { container, running: State?.Running === true };
    } catch (error) {
      if (error instanceof ContainerNotFoundError) return undefined;
      throw error;
    }
  }
}

/**
 * Keeps the process running while a call waits: the connection of a lease
 * never does (ADR 0004), and the first byte comes on that connection.
 */
const waits = new RefCount(idlePort());

/** A port that keeps no message and, once ref'd, keeps this process running. */
function idlePort(): MessagePort {
  const { port1 } = new MessageChannel();
  port1.start();
  port1.unref();
  return port1;
}
