/** One piece of the test's work that was in flight, so the clock could not move. */
export type PendingWork =
  /** An HTTP request (node:http, node:https, fetch or HTTP/2), from its start until its client closed it. */
  | {
      readonly kind: 'request';
      readonly method: string;
      readonly url: string;
      readonly pendingMs: number;
    }
  /** An async operation whose type is not a known wait, such as a file write or a DNS lookup. */
  | {
      readonly kind: 'operation';
      readonly type: string;
      readonly pendingMs: number;
    };

/** One line of a report: what the work is, and how long it has been in flight. */
export function describe(work: PendingWork): string {
  const what =
    work.kind === 'request'
      ? `${work.method} ${work.url}`
      : `an operation of type ${work.type}`;
  return `${what}, pending ${Math.round(work.pendingMs)} ms`;
}

/** The test ended while work of its IdleClock's scope was still in flight. */
export class PendingWorkError extends Error {
  override readonly name = 'PendingWorkError';
  /** Each piece of work in flight at the disposal, in the order it started. */
  readonly pending: readonly PendingWork[];

  constructor(pending: readonly PendingWork[]) {
    super(
      [
        `The test ended with ${pending.length} ${pending.length === 1 ? 'piece' : 'pieces'} of work in flight, so its IdleClock could not move:`,
        ...pending.map((work) => `  ${describe(work)}`),
      ].join('\n'),
    );
    this.pending = pending;
  }
}
