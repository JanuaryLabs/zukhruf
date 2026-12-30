import { NotJsonError } from '../refused-data-error.ts';

// The value of the JSON text that a file holds, or a line of it, which `where`
// names.
export function parseJson(text: string, where?: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new NotJsonError(
      error,
      where === undefined ? undefined : { where, text },
    );
  }
}
