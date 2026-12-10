import type { PostgresParameter } from '@zukhruf/sql/postgres';

import { identifier } from '../sql/identifier.ts';
import { type Scalar, type SqlDialect, scalar } from '../sql/where.ts';
import { bind } from './bind.ts';

/** The filter SQL of Postgres: `$1` placeholders, and a boolean binds as a boolean. */
export const dialect: SqlDialect<PostgresParameter[], Scalar> = {
  identifier,
  bind,
  value: scalar,
};
