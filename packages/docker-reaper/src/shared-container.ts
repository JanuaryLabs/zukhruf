import { addAbortListener } from 'node:events';

import { type Clock, delay } from '@zukhruf/async';
import { type Container, ContainerNotFoundError } from '@zukhruf/docker';
import type { DockerLease } from '@zukhruf/docker-lease';
import { type Lease, LeaseController } from '@zukhruf/lease';

/** The pause before a wait whose connection was cut begins again. */
const PAUSE = 1000;

/** A container that this process uses with others. Its disposal ends the use, not the container. */
export interface SharedContainer extends Lease, AsyncDisposable {
  readonly container: Container;
}

/** The use of a shared container. The keeper sees the lease of the user, and ends the container with the last one. */
export class ContainerUse implements SharedContainer {
  readonly container: Container;
  readonly #lease: DockerLease;
  readonly #controller: LeaseController;
  readonly #clock: Clock;
  /** Ends the two waits. */
  readonly #over = new AbortController();
  /** The owner can live much longer than this use, so its signal must not keep it. */
  readonly #listening: Disposable;

  /** `ended` aborts when the owner ends. */
  constructor(
    container: Container,
    keeper: Container,
    lease: DockerLease,
    ended: AbortSignal,
    clock: Clock,
  ) {
    this.container = container;
    this.#clock = clock;
    this.#lease = lease;
    this.#controller = new LeaseController(container.id);
    this.#listening = addAbortListener(ended, () => this.#lose(ended.reason));
    addAbortListener(lease.signal, () => this.#lose(lease.signal.reason));
    // `not-running` would not wait for a container that did not start yet.
    void this.#loseWith(container, 'removed', 'The shared container is gone.');
    void this.#loseWith(
      keeper,
      'not-running',
      `The keeper ${keeper.id} of the shared container ended.`,
    );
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
    this.#over.abort();
    this.#listening[Symbol.dispose]();
    this.#lease.abandon();
  }

  async #loseWith(
    container: Container,
    condition: 'removed' | 'not-running',
    message: string,
  ): Promise<void> {
    const options = { ref: false, signal: this.#over.signal };
    for (;;) {
      try {
        await container.wait({ ...options, condition });
        break;
      } catch (error) {
        if (this.#over.signal.aborted) return;
        if (error instanceof ContainerNotFoundError) break;
      }
      // A cut connection tells nothing about the container. When the lease was
      // cut too, its signal ends the pause.
      try {
        await delay(PAUSE, { ...options, clock: this.#clock });
      } catch {
        return;
      }
    }
    this.#lose(new Error(message));
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.#giveUp();
  }
}
