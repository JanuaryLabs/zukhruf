import { ErrorScope } from '@zukhruf/errors';

/** The one scope of the package. `index.ts` does not export it. */
const errors = new ErrorScope('@zukhruf/hugging-face');

/**
 * The text of a card, or of the `.huggingface.yaml` that replaces its keys,
 * breaks a rule of `DatasetCard.parse`. The author of the dataset can fix it,
 * and nothing else can be said about the dataset until then. The message is
 * one line, `<file>: line N: <reason>` or `<file>: <reason>`, where N is the
 * line of the file. A line feed or a carriage return of the text is an escape in
 * the reason, such as `\n`.
 */
export class RefusedCardError extends Error {
  override readonly name = 'RefusedCardError';
  static {
    errors.brandOperational(this, 'RefusedCardError');
  }

  /** `reason` says which rule the text breaks. `line` is the line of the file, when it is known. */
  constructor(
    file: string,
    reason: string,
    { line, ...options }: ErrorOptions & { readonly line?: number } = {},
  ) {
    const place = line === undefined ? file : `${file}: line ${line}`;
    super(`${place}: ${reason}`, options);
  }
}
