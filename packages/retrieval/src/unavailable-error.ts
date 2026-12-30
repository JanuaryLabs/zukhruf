/**
 * An error that means "this source did not answer". It has a name of its own:
 * `Error`, `TypeError` and `DOMException` type theirs as `string`, so a bug
 * does not pass for a source that is down. AWS SDK errors end their names
 * in `Exception` (ADR 0037).
 */
export type UnavailableError = Error & {
  readonly name: `${string}Error` | `${string}Exception`;
};

/**
 * A class of such errors, as a retriever, a postprocessor or a
 * passage store lists it in `unavailable`. An abstract one stands for each of
 * its subclasses (ADR 0037).
 */
export type UnavailableErrorClass = abstract new (
  ...args: never[]
) => UnavailableError;

/**
 * Whether the retriever, postprocessor or passage store declares the error in
 * `unavailable`, so a search goes on without it. Any other error is a bug (ADR 0037).
 */
export const isUnavailableError = (
  error: unknown,
  source: { readonly unavailable: readonly UnavailableErrorClass[] },
): error is UnavailableError =>
  source.unavailable.some((kind) => error instanceof kind);

/**
 * The list of a part of a composite. The compiler refuses a part without one,
 * but a host in JavaScript has no compiler: without this check, the error of
 * its source gives way to a TypeError on the day the source is down.
 */
export function unavailableOf(
  part: string,
  source: { readonly unavailable: readonly UnavailableErrorClass[] },
): readonly UnavailableErrorClass[] {
  const declared: unknown = source.unavailable;
  if (!Array.isArray(declared)) {
    throw new TypeError(
      `${part} has no list \`unavailable\` of the error classes that mean that it did not answer`,
    );
  }
  return source.unavailable;
}
