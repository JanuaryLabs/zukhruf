/** The text of a JSON Lines file: each row as JSON on a line that a newline ends. */
export const lines = (...rows: readonly unknown[]) =>
  rows.map((row) => `${JSON.stringify(row)}\n`).join('');
