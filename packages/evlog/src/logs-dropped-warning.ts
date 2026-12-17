import type { DrainDropReason } from 'evlog/pipeline';

// A sink's pipeline dropped a batch: the store refused it, or the buffer was
// full. It is emitted with process.emitWarning, never thrown, so an app routes
// it by listening to the process 'warning' event (ADR 0009).
export class LogsDroppedWarning extends Error {
  readonly code = 'ZUKHRUF_EVLOG_LOGS_DROPPED';
  readonly detail: string;
  readonly sink: string;
  readonly count: number;
  readonly reason: DrainDropReason;

  constructor(
    sink: string,
    count: number,
    reason: DrainDropReason,
    options?: ErrorOptions,
  ) {
    super(`The ${sink} sink dropped ${count} event(s): ${reason}`, options);
    this.name = 'LogsDroppedWarning';
    this.detail = `sink: ${sink}`;
    this.sink = sink;
    this.count = count;
    this.reason = reason;
  }
}
