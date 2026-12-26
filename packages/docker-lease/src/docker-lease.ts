import type { RequestOptions } from '@zukhruf/docker';
import { type Lease, LeaseController } from '@zukhruf/lease';

/** The container that a lease stands for. */
export interface HeldContainer extends AsyncDisposable {
  readonly id: string;
  /** Aborts when the container ends and this process did not end it. */
  readonly lost: AbortSignal;
  /** Whether the container runs and the engine still has the connection of the owner. */
  isHeld(options: RequestOptions): Promise<boolean>;
  /** Closes the connection of the owner, with no request. */
  abandon(): void;
}

/** A container on a Docker engine that lives until this process ends or gives it up. */
export class DockerLease implements Lease, AsyncDisposable {
  readonly #container: HeldContainer;
  readonly #controller: LeaseController;
  readonly #abandoned = new AbortController();

  /** `subject` names the lease in its LeaseLostError. */
  constructor(container: HeldContainer, subject: string) {
    this.#container = container;
    this.#controller = new LeaseController(subject);
    const { lost } = container;
    const lose = () => this.#controller.lose(lost.reason);
    if (lost.aborted) lose();
    else lost.addEventListener('abort', lose, { once: true });
  }

  /** The id of the container. */
  get id(): string {
    return this.#container.id;
  }

  /** Aborts once with LeaseLostError when the lease ends before its owner gave it up. */
  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  /**
   * Asks the engine whether this process still has the lease. `signal` tells a
   * loss as soon as the connection ends. A connection that stopped with no end
   * tells nothing, and this call then does.
   * With `ref: false`, the question does not keep the process running.
   */
  async isHeld(options: RequestOptions = {}): Promise<boolean> {
    return (
      !this.#abandoned.signal.aborted &&
      !this.signal.aborted &&
      (await this.#container.isHeld(options))
    );
  }

  /**
   * Gives the lease up by closing its connection, and does not wait: the
   * engine then removes the container. It sends no request, so it works on an
   * engine that stopped answering and keeps no process running. The name can
   * still be taken for a moment after it returns. A disposal after it does
   * nothing more.
   */
  abandon(): void {
    this.#abandoned.abort();
    this.#controller.end();
    this.#container.abandon();
  }

  /**
   * Closes the connection, removes the container by its id, so never the lease
   * of a later owner of the name, and waits until the engine confirms that it
   * is gone. Rejects when the engine cannot tell.
   */
  async [Symbol.asyncDispose](): Promise<void> {
    if (this.#abandoned.signal.aborted) return;
    this.#controller.end();
    await this.#container[Symbol.asyncDispose]();
  }
}
