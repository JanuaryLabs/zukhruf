/** Work that held a TestClock when the test ended. */
export type PendingWork =
  /** An attached target whose idle() had not resolved. Its index is its place in the order of attach calls, from 0. */
  | {
      readonly kind: 'target';
      readonly index: number;
      readonly pendingMs: number;
    }
  /** A step that the test started and did not await. */
  | {
      readonly kind: 'step';
      readonly step: 'tick' | 'next' | 'until' | 'setSystemTime';
      readonly pendingMs: number;
    };

/** One line of a report: what the work is, and how long it has been pending. */
function describe(work: PendingWork): string {
  const what =
    work.kind === 'target'
      ? `attached target ${work.index}`
      : `the step ${work.step}()`;
  return `${what}, pending ${Math.round(work.pendingMs)} ms`;
}

/** The test ended while work held its TestClock. */
export class PendingWorkError extends Error {
  override readonly name = 'PendingWorkError';
  /** Each attached target that was not idle, in the order of attach calls, then the step in progress. */
  readonly pending: readonly PendingWork[];

  constructor(pending: readonly PendingWork[]) {
    super(
      [
        `The test ended with ${pending.length} ${pending.length === 1 ? 'piece' : 'pieces'} of work that held its TestClock:`,
        ...pending.map((work) => `  ${describe(work)}`),
      ].join('\n'),
    );
    this.pending = pending;
  }
}
