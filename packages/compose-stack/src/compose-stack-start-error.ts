import type { ContainerState } from '@zukhruf/docker';

import { ComposeCommandError } from './compose-command-error.ts';
import { errors } from './errors.ts';

/** What the engine said about a service when the start failed. */
export type ServiceState = {
  readonly name: string;
  readonly health?: string;
} & (
  | { readonly state: 'exited'; readonly exitCode: number }
  | {
      readonly state:
        Exclude<NonNullable<ContainerState['Status']>, 'exited'> | 'unknown';
    }
);

/** What the engine said about a container of a service when the start failed. */
export interface ServiceReport {
  readonly state: ServiceState;
  readonly failed: boolean;
  /** The last lines of the output. */
  readonly tail: string;
}

// startFailure reaches the private fields through the bridge, which the class
// fills in its static block, so that no host sees a method for it.
const bridge: {
  withFailedEnd: (
    error: ComposeStackStartError,
    cause: SuppressedError,
  ) => ComposeStackStartError;
} = {
  withFailedEnd: () => {
    throw new Error(
      'compose-stack: the ComposeStackStartError class has not loaded',
    );
  },
};

/** A service of the stack failed. The message has its last lines, for a person to read (ADR 0002). */
export class ComposeStackStartError extends Error {
  override readonly name = 'ComposeStackStartError';
  static {
    errors.brand(this, 'ComposeStackStartError');
    bridge.withFailedEnd = (error, cause) =>
      new ComposeStackStartError(error.#project, error.#reports, { cause });
  }
  readonly #project: string;
  readonly #reports: readonly ServiceReport[];
  readonly services: readonly ServiceState[];

  /**
   * `project` is the name of the stack, and `reports` has one service or more
   * that failed. A `cause` that is a SuppressedError says that the end of the
   * stack failed too.
   */
  constructor(
    project: string,
    reports: readonly ServiceReport[],
    options?: ErrorOptions,
  ) {
    const failed = reports.filter((report) => report.failed);
    super(
      [
        `The stack ${project} did not start: ${failed.map(({ state }) => state.name).join(', ')} failed.`,
        ...failed.map(lastLines),
        ...failedEnds(options?.cause).map(
          (error) => `The end of the stack failed too: ${String(error)}`,
        ),
      ].join('\n'),
      options,
    );
    this.#project = project;
    this.#reports = reports;
    this.services = reports.map(({ state }) => state);
  }
}

function lastLines({ state, tail }: ServiceReport): string {
  const how =
    state.state === 'exited' ? `exited with ${state.exitCode}` : state.state;
  const health = state.health === undefined ? '' : `, ${state.health}`;
  return `${state.name} is ${how}${health}:\n${tail}`;
}

/** The failures of the end, the first one first: `await using` puts each later one around those before it. */
function failedEnds(cause: unknown): readonly unknown[] {
  return cause instanceof SuppressedError
    ? [...failedEnds(cause.suppressed), cause.error]
    : [];
}

/**
 * What a start rejects with. When its disposal fails too, `await using` gives
 * a SuppressedError, which says neither. The first failure then stays the one
 * that the caller gets. An error of this package has both in its cause, and a
 * ComposeStackStartError has the second one in its message too.
 */
export function startFailure(error: unknown): unknown {
  if (!(error instanceof SuppressedError)) return error;
  const first = startFailure(error.suppressed);
  if (first instanceof ComposeCommandError)
    return Object.assign(
      new ComposeCommandError(first.args, first.exitCode, first.stderr),
      { cause: error },
    );
  return first instanceof ComposeStackStartError
    ? bridge.withFailedEnd(first, error)
    : first;
}
