/**
 * Makes a name safe as one identifier, as SQLite reads a quoted identifier:
 * each `"` doubled, inside double quotes
 * (https://sqlite.org/lang_keywords.html). SQLite reads SQL text as a C
 * string, so a NUL in a name ends the statement; a name that holds a NUL
 * throws a RangeError instead (ADR 0016). SQLite keeps every other name,
 * the empty one too.
 */
export function quoteIdentifier(name: string): string {
  if (name.includes('\0'))
    throw new RangeError(
      `A SQLite identifier cannot hold a NUL, which ends the SQL text; this name holds one at index ${name.indexOf('\0')}.`,
    );
  return `"${name.replaceAll('"', '""')}"`;
}
