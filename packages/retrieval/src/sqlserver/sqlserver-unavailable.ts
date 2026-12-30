import {
  SqlServerConnectionClosedError,
  SqlServerDatabaseNotReachableError,
} from '@zukhruf/sql/sqlserver';

import type { UnavailableErrorClass } from '../unavailable-error.ts';

/** The errors that mean that SQL Server did not answer (ADR 0037). */
export const sqlServerUnavailable: readonly UnavailableErrorClass[] = [
  SqlServerDatabaseNotReachableError,
  SqlServerConnectionClosedError,
];
