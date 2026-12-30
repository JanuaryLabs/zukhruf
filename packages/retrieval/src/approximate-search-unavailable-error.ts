import { errors } from './errors.ts';

/**
 * The engine has no approximate vector search: SQL Server refused the SQL of
 * `ApproximateSearch`, as SQL Server 2025 does with error 102, because
 * `SELECT TOP … WITH APPROXIMATE` needs a DiskANN vector index of version 3
 * (ADR 0026). The cause is the error of the engine.
 */
export class ApproximateSearchUnavailableError extends Error {
  override readonly name = 'ApproximateSearchUnavailableError';
  static {
    errors.brand(this, 'ApproximateSearchUnavailableError');
  }

  constructor(options: { readonly cause: unknown }) {
    super(
      'Approximate search needs a DiskANN vector index of version 3, which Azure SQL Database, SQL database in Microsoft Fabric and Azure SQL Managed Instance on the Always-up-to-date policy have; use ExactSearch on other engines',
      options,
    );
  }
}
