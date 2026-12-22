import type { OwnedContainer } from '@zukhruf/docker';
import { type Lease, LeaseController } from '@zukhruf/lease';

/** A container on a Docker engine that lives until this process ends or disposes it. */
export class DockerLease implements Lease, AsyncDisposable {
  readonly #container: OwnedContainer;
  readonly #controller: LeaseController;

  /** `ended` aborts at the end of the container, and `subject` names the lease in its LeaseLostError. */
  constructor(container: OwnedContainer, ended: AbortSignal, subject: string) {
    this.#container = container;
    this.#controller = new LeaseController(subject);
    const lose = () => this.#controller.lose(ended.reason);
    if (ended.aborted) lose();
    else ended.addEventListener('abort', lose, { once: true });
  }

  /** The id of the container. */
  get id(): string {
    return this.#container.id;
  }

  /** Aborts once with LeaseLostError when the lease ends before its disposal. */
  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  /** Removes the container by its id, so never the lease of a later owner of the name. */
  async [Symbol.asyncDispose](): Promise<void> {
    this.#controller.end();
    await this.#container[Symbol.asyncDispose]();
  }
}
