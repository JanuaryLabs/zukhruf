import { addAbortListener } from 'node:events';

import { ContainerNotFoundError, type OwnedContainer } from '@zukhruf/docker';
import type { DockerLease } from '@zukhruf/docker-lease';
import { LeaseController } from '@zukhruf/lease';

import type { LeasedContainer } from './leased-container.ts';

/** A container in the process namespace of its own lease, so the kernel ends it with that lease. */
export class NamespacedContainer implements LeasedContainer {
  readonly container: OwnedContainer;
  readonly #lease: DockerLease;
  readonly #controller: LeaseController;
  /** The owner can live much longer than this container, so its signal must not keep it. */
  readonly #listening: Disposable;

  /** `ended` aborts when the owner ends. */
  constructor(
    container: OwnedContainer,
    lease: DockerLease,
    ended: AbortSignal,
  ) {
    this.container = container;
    this.#lease = lease;
    this.#controller = new LeaseController(container.id);
    this.#listening = addAbortListener(ended, () => this.#lose(ended.reason));
    addAbortListener(lease.signal, () => this.#lose(lease.signal.reason));
    void this.#endWithContainer();
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  #lose(cause: unknown): void {
    this.#controller.lose(cause);
    this.#giveUp();
  }

  #giveUp(): void {
    this.#controller.end();
    this.#listening[Symbol.dispose]();
    this.#lease.abandon();
  }

  /**
   * A lease of a container that is gone would run until the process ends. When
   * the lease ends first, its own signal comes first: the engine tells of the
   * removal only after it removed the container.
   */
  async #endWithContainer(): Promise<void> {
    try {
      await this.container.wait({ condition: 'removed', ref: false });
    } catch (error) {
      // A cut connection does not tell that the container is gone. The lease
      // then ends with its own connection, the disposal or the process.
      if (!(error instanceof ContainerNotFoundError)) return;
    }
    this.#giveUp();
  }

  /** The lease ends also when the engine does not answer the removal. */
  async [Symbol.asyncDispose](): Promise<void> {
    const removed = this.container[Symbol.asyncDispose]();
    this.#giveUp();
    await removed;
  }
}
