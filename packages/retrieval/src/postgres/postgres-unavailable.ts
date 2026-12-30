import { PostgresConnectionClosedError } from '@zukhruf/sql/postgres';

import type { UnavailableErrorClass } from '../unavailable-error.ts';

/** The errors that mean that Postgres did not answer (ADR 0037). */
export const postgresUnavailable: readonly UnavailableErrorClass[] = [
  PostgresConnectionClosedError,
];
