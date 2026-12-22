import type { Referable } from './ref-count.ts';

/**
 * A handle of the event loop with nothing to do, unref'd at first. While it is
 * ref'd, it keeps the process running, for work whose own handles do not: a
 * wait on a socket that others unref'd. Give it to a RefCount. It is a port
 * and not a timer, so a mocked clock does not touch it.
 */
export class IdleHandle implements Referable {
  readonly #port = new MessageChannel().port1;

  constructor() {
    this.#port.unref();
  }

  ref(): void {
    this.#port.ref();
  }

  unref(): void {
    this.#port.unref();
  }
}
