/**
 * Makes a name safe as one identifier, as QUOTENAME does: each `]` doubled,
 * inside brackets. A name over 128 characters, the length of `sysname`,
 * throws a RangeError where QUOTENAME gives NULL (ADR 0011).
 */
export function quoteIdentifier(name: string): string {
  if (name.length > 128)
    throw new RangeError(
      `A SQL Server identifier has at most 128 characters; this name has ${name.length}.`,
    );
  return `[${name.replaceAll(']', ']]')}]`;
}
