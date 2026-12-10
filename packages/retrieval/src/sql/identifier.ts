/** A table or column name as one SQLite identifier: a `"` inside it is doubled, so the name never ends the identifier. SQLite has no length limit for a name, so the Postgres path quotes with `quoteIdentifier` of @zukhruf/sql/postgres instead (#7839). */
export const identifier = (name: string): string =>
  `"${name.replaceAll('"', '""')}"`;
