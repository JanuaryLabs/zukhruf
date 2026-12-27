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

/** A service of the stack failed. The message has its last lines, for a person to read (ADR 0002). */
export class ComposeStackStartError extends Error {
  override readonly name = 'ComposeStackStartError';
  static {
    errors.brand(this, 'ComposeStackStartError');
  }
  readonly services: readonly ServiceState[];

  constructor(
    message: string,
    services: readonly ServiceState[],
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.services = services;
  }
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
  if (!(first instanceof ComposeStackStartError)) return first;
  const { message, services } = first;
  return new ComposeStackStartError(
    `${message}\nThe end of the stack failed too: ${String(error.error)}`,
    services,
    { cause: error },
  );
}
