import type { PostgresParameter } from '@zukhruf/sql/postgres';

/**
 * Adds a value to the positional parameters of a statement and gives its
 * placeholder, `$1` for the first, as the Postgres wire protocol numbers them.
 */
export function bind(
  parameters: PostgresParameter[],
  value: PostgresParameter,
): string {
  parameters.push(value);
  return `$${parameters.length}`;
}
