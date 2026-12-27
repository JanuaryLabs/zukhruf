import { RefusedDataError } from '../refused-data-error.ts';
import type { Document } from './corpus.ts';
import type { QueryFormat } from './query-format.ts';
import type { IdFields } from './row-file.ts';
import type { Row } from './row.ts';

/** The id of the row, which `seen` does not hold yet. */
export function newId(
  row: Row,
  seen: { has(id: string): boolean },
  names: IdFields,
): string {
  const id = row.id(names);
  if (seen.has(id))
    throw new RefusedDataError(
      `${row.where}: the ${names.join(' or ')} "${id}" is listed a second time`,
    );
  return id;
}

/**
 * The query of the row, which `format` parses from its fields with the id
 * fields `ids` left out; the error of a row that does not parse starts with its
 * place.
 */
export function parseQuery<Q>(
  row: Row,
  format: QueryFormat<Q>,
  ids: IdFields,
): Q {
  const fields = Object.fromEntries(
    Object.entries(row.fields).filter(
      ([name]) => !ids.some((id) => id === name),
    ),
  );
  try {
    return format.parse(fields);
  } catch (error) {
    throw new RefusedDataError(
      `${row.where}: ${Error.isError(error) ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

/** The document of the row: a `text` and an optional `title`. */
export function parseDocument(row: Row): Document {
  const title = row.field('title');
  if (title !== undefined && typeof title !== 'string')
    throw row.fieldError('title', 'a string or missing', title);
  const text = row.field('text');
  if (typeof text !== 'string') throw row.fieldError('text', 'a string', text);
  return { title, text };
}
