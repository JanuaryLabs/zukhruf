/**
 * Makes a name safe as one identifier, as pg's `escapeIdentifier` does: each
 * `"` doubled, inside double quotes. Postgres keeps only NAMEDATALEN-1 = 63
 * bytes of an identifier and cuts a longer one with a NOTICE, so two long
 * names that share their first 63 bytes name one object
 * (https://www.postgresql.org/docs/current/sql-syntax-lexical.html#SQL-SYNTAX-IDENTIFIERS).
 * A name over 63 bytes in UTF-8 throws a RangeError instead (ADR 0012).
 */
export function quoteIdentifier(name: string): string {
  const bytes = Buffer.byteLength(name, 'utf8');
  if (bytes > 63)
    throw new RangeError(
      `A Postgres identifier has at most 63 bytes; this name has ${bytes}.`,
    );
  return `"${name.replaceAll('"', '""')}"`;
}
