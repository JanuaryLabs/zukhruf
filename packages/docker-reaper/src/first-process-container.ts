import { addAbortListener } from 'node:events';

import type { OwnedContainer } from '@zukhruf/docker';
import { LeaseController } from '@zukhruf/lease';

import type { LeasedContainer } from './leased-container.ts';

/** A container whose program is process 1. It has no lease of its own, so only the end of its owner ends its lease. */
export class FirstProcessContainer implements LeasedContainer {
  readonly container: OwnedContainer;
  readonly #controller: LeaseController;
  /** The owner can live much longer than this container, so its signal must not keep it. */
  readonly #listening: Disposable;

  /** `ended` aborts when the owner ends. */
  constructor(container: OwnedContainer, ended: AbortSignal) {
    this.container = container;
    this.#controller = new LeaseController(container.id);
    this.#listening = addAbortListener(ended, () =>
      this.#controller.lose(ended.reason),
    );
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  /** The lease ends first, so an end of the owner during the removal is no loss. */
  async [Symbol.asyncDispose](): Promise<void> {
    this.#controller.end();
    this.#listening[Symbol.dispose]();
    await this.container[Symbol.asyncDispose]();
  }
}
