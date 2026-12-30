import { ErrorScope } from '@zukhruf/errors';

/** The errors of the pool (@zukhruf/errors ADR 0002); pool-warning.ts brands PoolWarning with it. */
export const errors = new ErrorScope('@zukhruf/pool');

/** The failure of a job as data: the name and the message of what the worker threw (ADR 0019). */
export interface Failure {
  readonly name: string;
  readonly message: string;
}

/** What a worker threw as a failure, which the owner fails the job with. */
export function failureFromError(error: unknown): Failure {
  return Error.isError(error)
    ? { name: error.name, message: error.message }
    : { name: 'Error', message: String(error) };
}

/**
 * The failure of a failed job, from its output in the store: the name and
 * the message that the owner failed it with, or the message of the store's
 * monitor, which fails a job whose time limit or heartbeat ended (pg-boss
 * plans.js:2376, 2384).
 */
export function failureFromOutput(output: unknown): Failure {
  if (
    typeof output === 'object' &&
    output !== null &&
    'name' in output &&
    'message' in output
  )
    return { name: String(output.name), message: String(output.message) };
  if (
    typeof output === 'object' &&
    output !== null &&
    'value' in output &&
    typeof output.value === 'object' &&
    output.value !== null &&
    'message' in output.value
  )
    return { name: 'Error', message: String(output.value.message) };
  return { name: 'Error', message: JSON.stringify(output) };
}

/**
 * The job failed its last run: the worker failed or exited, the kind's time
 * limit ended, or its heartbeat lapsed. `cause` is that failure, made again
 * from the name and the message in the store (ADR 0019). Temporal's
 * ActivityFailure.
 */
export class JobFailedError extends Error {
  override readonly name = 'JobFailedError';

  static {
    errors.brand(this, 'JobFailedError');
  }

  declare readonly cause: Error;

  constructor(id: string, cause: Error) {
    super(`The job ${id} failed its last run`, { cause });
  }
}

/**
 * A worker that cannot serve now: it is well, but what it needs is busy, as
 * HTTP 503 says. `ready()` or `run()` of a worker rejects with it, and the
 * owner keeps the job and tries again after a back-off, until the kind's
 * `expireInSeconds` (ADR 0029). BullMQ's RateLimitError.
 */
export class WorkerUnavailableError extends Error {
  override readonly name = 'WorkerUnavailableError';

  static {
    errors.brand(this, 'WorkerUnavailableError');
  }

  /** `reason` says what is busy, such as `Vision is at capacity`. */
  constructor(reason: string, options?: ErrorOptions) {
    super(`The worker cannot serve now: ${reason}`, options);
  }
}

/** The job was cancelled, by cancel() of a handle or by the abort of a run. Temporal's CancelledFailure. */
export class JobCancelledError extends Error {
  override readonly name = 'JobCancelledError';

  static {
    errors.brand(this, 'JobCancelledError');
  }

  constructor(id: string) {
    super(`The job ${id} was cancelled.`);
  }
}

/**
 * The store has no job with the id of a handle: the store deleted it after
 * its retention, it belongs to another revision, or it never existed.
 * Temporal's WorkflowNotFoundError.
 */
export class JobNotFoundError extends Error {
  override readonly name = 'JobNotFoundError';

  static {
    errors.brand(this, 'JobNotFoundError');
  }

  constructor(id: string) {
    super(
      `The store has no job ${id}: it was deleted after its retention, it belongs to another revision of the kind, or it never existed.`,
    );
  }
}

/**
 * The store holds a newer revision of the kind, so this host's revision is
 * deprecated: it sends no job and owns no workers (ADR 0022). Amazon SWF's
 * ACTIVITY_TYPE_DEPRECATED.
 */
export class DeprecatedRevisionError extends Error {
  override readonly name = 'DeprecatedRevisionError';

  static {
    errors.brand(this, 'DeprecatedRevisionError');
  }

  /** The name of the kind. */
  readonly kind: string;
  /** The revision of this host. */
  readonly revision: number;
  /** The newest revision of the kind in the store. */
  readonly newest: number;

  constructor(options: { kind: string; revision: number; newest: number }) {
    super(
      `Revision ${options.revision} of the kind ${options.kind} is deprecated: the store holds revision ${options.newest}. Update the host.`,
    );
    this.kind = options.kind;
    this.revision = options.revision;
    this.newest = options.newest;
  }
}

/** A wait or a call of a Pool after its disposal. .NET's ObjectDisposedException. */
export class DisposedError extends Error {
  override readonly name = 'DisposedError';

  static {
    errors.brand(this, 'DisposedError');
  }

  constructor() {
    super('The pool is disposed: it sends and waits no more. Make a new Pool.');
  }
}
