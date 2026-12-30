// An id names a document or a query. The empty string names nothing, and no
// line of a TREC file can hold it, so each part that takes ids refuses it with
// this sentence and its own error class, and no writer needs a check (ranking
// ADR 0029). `Row.id` has a sentence of its own, since a row also holds numbers.
export const NON_EMPTY = 'a non-empty string';

export function emptyId(which: string): string {
  return `${which} is ${NON_EMPTY}, not ""`;
}
