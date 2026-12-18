/**
 * The system will sleep. Give waitUntil the work that must settle first; the
 * package acknowledges the sleep to powerd when all of it has settled, and
 * powerd waits at most 28 s (ADR 0004).
 */
export class WillSleepEvent {
  readonly from: 'fullWake' | 'darkWake';
  readonly #keep: (work: PromiseLike<unknown>) => void;

  /** keep takes each promise of the dispatch, and throws once it has ended. */
  constructor(
    from: 'fullWake' | 'darkWake',
    keep: (work: PromiseLike<unknown>) => void,
  ) {
    this.from = from;
    this.#keep = keep;
  }

  /** As ExtendableEvent.waitUntil() of the web: only while the listeners run. */
  waitUntil(work: PromiseLike<unknown>): void {
    this.#keep(work);
  }
}
