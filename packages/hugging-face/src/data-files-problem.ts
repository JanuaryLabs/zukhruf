import { quote } from '@zukhruf/errors';

export type DataFilesProblem = {
  /** Why the config gives no files, with no file name and no full stop: `${card.configsFile}: ${message}` is the whole line. */
  readonly message: string;
} & (
  | {
      readonly kind: 'unmatched-pattern';
      readonly config: string;
      readonly split: string;
      readonly pattern: string;
    }
  | {
      readonly kind: 'unsupported-pattern';
      readonly config: string;
      readonly split: string;
      readonly pattern: string;
    }
  | {
      readonly kind: 'unsupported-data-dir';
      readonly config: string;
      readonly dataDir: string;
    }
  | {
      readonly kind: 'unplaced-files';
      readonly config: string;
      readonly files: readonly [string, ...string[]];
    }
  | {
      readonly kind: 'unsupported-files';
      readonly config: string;
      readonly files: readonly [string, ...string[]];
    }
  | {
      readonly kind: 'refused-split-name';
      readonly config: string;
      readonly file: string;
      readonly split: string;
    }
  | { readonly kind: 'no-data-files'; readonly config: string }
);

/** A problem before it has its message. The conditional type keeps the kinds apart, which `Omit` alone would merge. */
type Facts<P extends DataFilesProblem = DataFilesProblem> =
  P extends DataFilesProblem ? Omit<P, 'message'> : never;

/** Every problem of the package is made here, so each kind has one reason. */
export function dataFilesProblem(facts: Facts): DataFilesProblem {
  return { ...facts, message: reason(facts) };
}

// The five features of ADR 0004.
const UNSUPPORTED =
  'which holds [^x], [!x], [[:class:]], a backslash or a ** inside a part, and is not supported';

function reason(facts: Facts): string {
  const config = `the config ${quote(facts.config)}`;
  switch (facts.kind) {
    case 'unmatched-pattern':
      return `the split ${quote(facts.split)} of ${config} names ${quote(facts.pattern)}, which matches no data file`;
    case 'unsupported-pattern':
      return `the split ${quote(facts.split)} of ${config} names the glob ${quote(facts.pattern)}, ${UNSUPPORTED}`;
    case 'unsupported-data-dir':
      return `${config} has the data_dir ${quote(facts.dataDir)}, ${UNSUPPORTED}`;
    case 'unplaced-files':
      return `${config} names no data_files, and the search of datasets leaves out ${facts.files.map((file) => quote(file)).join(', ')}`;
    case 'unsupported-files':
      return `${config} names no data_files, and the search of datasets finds logs or agent tasks, which are no tables: ${facts.files.map((file) => quote(file)).join(', ')}`;
    case 'refused-split-name':
      return `${config} names no data_files, and the name of ${quote(facts.file)} gives the split ${quote(facts.split)}, which datasets does not take as the name of a split`;
    case 'no-data-files':
      return `${config} names no data_files, and the search of datasets finds no data file`;
  }
}
