import type {
  Experimental_BatchReference,
  Experimental_BatchStatus,
  Experimental_TextBatchItemResult,
  Output,
  ToolSet,
} from 'ai';

import type { Route } from './route.ts';

// The AI SDK's counts of a batch's requests, which a provider may leave out
// of a status (@ai-sdk/provider BatchV4Status: `requestCounts?`).
export type RequestCounts = NonNullable<
  Experimental_BatchStatus['requestCounts']
>;

// One provider batch that a send started: the route it runs on and that
// route's place among the sending's routes, the AI SDK's reference to it,
// the ids of the requests that it holds, the sha256 of those requests as the
// route filled them, with the output's response format (ADR 0012), and the
// wall time just before the provider was asked, which a file saved before
// ADR 0013 does not have.
export type Sent = {
  readonly route: Route;
  readonly index: number;
  readonly batch: Experimental_BatchReference;
  readonly ids: ReadonlySet<string>;
  readonly sha256: string;
  readonly startedAt?: string;
};

// A start that a route's provider is asked for, before it gave a batch.
export type Starting = Required<Omit<Sent, 'batch'>>;

// An attempt whose batch the provider still runs, the counts of its last
// status, and the clock time (performance.now()) at which its completed
// count last rose, or at which this process started or attached to it.
export class Running {
  readonly state = 'running';
  readonly sent: Sent;
  readonly counts: RequestCounts | undefined;
  readonly progressedAt: number;

  constructor(
    sent: Sent,
    counts: RequestCounts | undefined,
    progressedAt: number,
  ) {
    this.sent = sent;
    this.counts = counts;
    this.progressedAt = progressedAt;
  }

  // A rise of completed is progress; a rise of failed is not, because a
  // provider that fails a request now and then while it runs no other keeps
  // a batch from its end as surely as one that does nothing (#9062). A
  // status with no counts tells nothing, so the attempt keeps its own.
  polled(counts: RequestCounts | undefined, now: number): Running {
    if (counts === undefined) return this;
    return new Running(this.sent, counts, progressed(this, counts, now));
  }

  stalled(at: string, successor: Sent): Stalled {
    return new Stalled(
      this.sent,
      this.counts,
      this.progressedAt,
      at,
      successor,
    );
  }
}

// An attempt that stalled, so its successor runs the requests that had no
// answer then. The provider still runs it, and it is never cancelled: it
// races its successor, and whichever ends first answers a request. at is the
// wall time of the stall; counts and progressedAt go on as a running
// attempt's do.
export class Stalled {
  readonly state = 'stalled';
  readonly sent: Sent;
  readonly counts: RequestCounts | undefined;
  readonly progressedAt: number;
  readonly at: string;
  readonly successor: Sent;

  constructor(
    sent: Sent,
    counts: RequestCounts | undefined,
    progressedAt: number,
    at: string,
    successor: Sent,
  ) {
    this.sent = sent;
    this.counts = counts;
    this.progressedAt = progressedAt;
    this.at = at;
    this.successor = successor;
  }

  polled(counts: RequestCounts | undefined, now: number): Stalled {
    if (counts === undefined) return this;
    return new Stalled(
      this.sent,
      counts,
      progressed(this, counts, now),
      this.at,
      this.successor,
    );
  }
}

// The clock time of an attempt's last progress once counts are read: now
// when completed rose since its last counts, or else what it was.
function progressed(
  attempt: Running | Stalled,
  counts: RequestCounts,
  now: number,
): number {
  return attempt.counts !== undefined &&
    counts.completed > attempt.counts.completed
    ? now
    : attempt.progressedAt;
}

// One item that an ended batch gives.
export type BatchItem = Experimental_TextBatchItemResult<
  ToolSet,
  Output.Output<unknown>
>;

// An attempt whose batch the provider ended, with the status it ended in.
// Only an ended batch has results to read.
export class Ended {
  readonly state = 'ended';
  readonly sent: Sent;
  readonly status: Experimental_BatchStatus;
  readonly #read: () => AsyncIterable<BatchItem>;

  constructor(
    sent: Sent,
    status: Experimental_BatchStatus,
    read: () => AsyncIterable<BatchItem>,
  ) {
    this.sent = sent;
    this.status = status;
    this.#read = read;
  }

  results(): AsyncIterable<BatchItem> {
    return this.#read();
  }
}

export type Attempt = Running | Stalled | Ended;
