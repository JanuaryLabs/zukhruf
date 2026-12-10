import { type PostgresParameter, quoteIdentifier } from '@zukhruf/sql/postgres';

import { type Scalar, type SqlDialect, scalar } from '../sql/where.ts';
import { bind } from './bind.ts';

/** The filter SQL of Postgres: `$1` placeholders, and a boolean binds as a boolean. */
export const dialect: SqlDialect<PostgresParameter[], Scalar> = {
  identifier: quoteIdentifier,
  bind,
  value: scalar,
};
