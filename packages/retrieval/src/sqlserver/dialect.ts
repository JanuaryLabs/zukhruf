import {
  type SqlServerParameter,
  quoteIdentifier,
} from '@zukhruf/sql/sqlserver';

import { type Scalar, type SqlDialect, scalar } from '../sql/where.ts';
import { bind } from './bind.ts';

/**
 * The filter SQL of SQL Server: `@p0` placeholders, and a boolean binds as a
 * BIT, which compares with a BIT column. A string compares in the collation
 * of its column. A `bigint` binds exact (ADR 0009): mssql types one outside
 * the int range as a `BIGINT`.
 */
export const dialect: SqlDialect<Record<string, SqlServerParameter>, Scalar> = {
  identifier: quoteIdentifier,
  bind,
  value: scalar,
};
