import type { EngineApi } from '@zukhruf/docker';

import { errors } from './errors.ts';

/** What the engine said about a service when the start failed. */
export type ServiceState = {
  readonly name: string;
  readonly health?: string;
} & (
  | { readonly state: 'exited'; readonly exitCode: number }
  | {
      readonly state:
        | Exclude<NonNullable<EngineApi.ContainerState['Status']>, 'exited'>
        | 'unknown';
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
 * a SuppressedError, which says neither. A ComposeStackStartError then stays
 * one, with the second failure in its message and both in its cause.
 */
export function startFailure(error: unknown): unknown {
  if (
    !(error instanceof SuppressedError) ||
    !(error.suppressed instanceof ComposeStackStartError)
  )
    return error;
  const { message, services } = error.suppressed;
  return new ComposeStackStartError(
    `${message}\nThe end of the stack failed too: ${String(error.error)}`,
    services,
    { cause: error },
  );
}
