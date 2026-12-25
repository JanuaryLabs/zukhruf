import { RefusedDataError } from '../refused-data-error.ts';

// The value of the JSON text that a file holds. Text that is not JSON is
// refused with the message that the reader gives the SyntaxError of JSON.parse,
// which is the cause.
export function parseJson(
  text: string,
  refusal: (error: SyntaxError) => string,
): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new RefusedDataError(refusal(error), { cause: error });
  }
}
