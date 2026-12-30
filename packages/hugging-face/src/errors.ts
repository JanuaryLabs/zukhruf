import { inspect } from 'node:util';

import { ErrorScope, quote } from '@zukhruf/errors';

/** The one scope of the package. `index.ts` does not export it. */
const errors = new ErrorScope('@zukhruf/hugging-face');

/** \r alone ends a line in YAML, and `yaml` does not read it so. */
export const LINE_BREAK = /\r\n?|\n/g;

/**
 * The text of a card, or of the `.huggingface.yaml` that replaces its keys,
 * breaks a rule of `DatasetCard.parse`. The author of the dataset can fix it,
 * and nothing else can be said about the dataset until then. A family: only a
 * leaf is thrown, and the leaf says the next step (ADR 0009). The message is one
 * line, `<file>: line N: <sentence>` or `<file>: <sentence>`, where N is the line
 * of the file. A line feed or a carriage return of the text is an escape in the
 * sentence, such as `\n`.
 */
export abstract class RefusedCardError extends Error {
  abstract override readonly name:
    | 'CardYamlError'
    | 'CardAliasError'
    | 'CardValueError'
    | 'CardRepeatError'
    | 'TwoDefaultConfigsError'
    | 'CardNameError'
    | 'CardPathError';
  static {
    errors.brandFamily(this, 'RefusedCardError');
  }
}

/** `yaml` cannot read the text: repair the YAML. Its error is the cause. */
export class CardYamlError extends RefusedCardError {
  override readonly name = 'CardYamlError';
  static {
    errors.brandOperational(this, 'CardYamlError');
  }

  /** `line` is the line of the file, when it is known. */
  constructor(file: string, cause: Error, line: number | undefined) {
    const place = line === undefined ? file : `${file}: line ${line}`;
    // On one line: a message of `yaml` can quote a line break of the card.
    const problem = cause.message.replaceAll(LINE_BREAK, String.raw`\n`);
    super(`${place}: the YAML cannot be read: ${problem}`, { cause });
  }
}

/** An alias of the YAML stands for no value: point it at an anchor that is set before it. */
export class CardAliasError extends RefusedCardError {
  override readonly name = 'CardAliasError';
  static {
    errors.brandOperational(this, 'CardAliasError');
  }

  /** `anchor` is where the anchor of the alias is: around it, or not before it. */
  constructor(
    file: string,
    line: number,
    alias: string,
    anchor: 'around' | 'not-before',
  ) {
    super(
      anchor === 'around'
        ? `${file}: line ${line}: the alias ${quote(alias)} is inside its own anchor`
        : // The words of yaml, whose own error has no position.
          `${file}: line ${line}: the YAML cannot be read: Unresolved alias (the anchor must be set before the alias): ${quote(alias)}`,
    );
  }
}

/** A value of the YAML is not of the form that its key takes: write the expected value. */
export class CardValueError extends RefusedCardError {
  override readonly name = 'CardValueError';
  static {
    errors.brandOperational(this, 'CardValueError');
  }

  /** `what` names the value, such as `the YAML`. */
  constructor({
    file,
    what,
    verb = 'is',
    expected,
    given,
  }: {
    readonly file: string;
    readonly what: string;
    readonly verb?: 'is' | 'are';
    readonly expected: string;
    readonly given: unknown;
  }) {
    super(`${file}: ${what} ${verb} ${expected}, not ${shown(given)}`);
  }
}

/** A card declares a config twice, or a config a split: remove or rename one of the two. */
export class CardRepeatError extends RefusedCardError {
  override readonly name = 'CardRepeatError';
  static {
    errors.brandOperational(this, 'CardRepeatError');
  }

  /** `split` is the split that the config has twice; undefined when the config itself is there twice. */
  constructor(file: string, config: string, split: string | undefined) {
    super(
      split === undefined
        ? `${file}: the config ${quote(config)} is declared twice`
        : `${file}: the config ${quote(config)} has the split ${quote(split)} twice`,
    );
  }
}

/** Two configs are the default: take it from one of them. */
export class TwoDefaultConfigsError extends RefusedCardError {
  override readonly name = 'TwoDefaultConfigsError';
  static {
    errors.brandOperational(this, 'TwoDefaultConfigsError');
  }

  constructor(file: string, first: string, second: string) {
    super(
      `${file}: two configs are the default, ${quote(first)} and ${quote(second)}`,
    );
  }
}

/** Hugging Face datasets does not take the name of a config or of a split: rename it. */
export class CardNameError extends RefusedCardError {
  override readonly name = 'CardNameError';
  static {
    errors.brandOperational(this, 'CardNameError');
  }

  /** With `split`, the name that is refused is that of the split, else that of the config. */
  constructor(
    file: string,
    refused:
      | { readonly config: string }
      | { readonly config: string; readonly split: string },
  ) {
    const config = `${file}: the config ${quote(refused.config)}`;
    super(
      'split' in refused
        ? `${config} has the split ${quote(refused.split)}, which datasets does not take as the name of a split: a name is words of letters, digits and underscores, joined by dots`
        : `${config} has one of < > : / \\ | ? * in its name, which Hugging Face datasets refuses`,
    );
  }
}

/** A config names a path that no dataset can hold: write it relative to the root of the dataset. */
export class CardPathError extends RefusedCardError {
  override readonly name = 'CardPathError';
  static {
    errors.brandOperational(this, 'CardPathError');
  }

  constructor(file: string, config: string, path: string) {
    super(
      `${file}: the config ${quote(config)} names ${quote(path)}: a path is relative to the root of the dataset, with no empty, "." or ".." part and no lone surrogate`,
    );
  }
}

/** On one line: with `compact: true` and an infinite `breakLength`, `inspect` breaks no list. */
function shown(value: unknown): string {
  return inspect(value, {
    breakLength: Infinity,
    compact: true,
    maxStringLength: 128,
  });
}
