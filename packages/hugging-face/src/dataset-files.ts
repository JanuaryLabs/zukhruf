import { hasFiles, isDataFile } from './data-file.ts';
import { matchPattern } from './data-files-pattern.ts';
import { type FoundFiles, searchDataFiles } from './data-files-search.ts';
import type { DatasetCard } from './dataset-card.ts';
import { type DataFilesPatterns, DatasetConfig } from './dataset-config.ts';

/** split → files relative to the root: the order of the patterns, the matches of each glob in byte order, a file that two patterns match twice. */
export type DataFiles = ReadonlyMap<string, readonly [string, ...string[]]>;

export type DataFilesProblem =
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
  | { readonly kind: 'no-data-files'; readonly config: string };

export type ConfigFiles =
  | {
      readonly kind: 'resolved';
      readonly name: string;
      readonly splits: DataFiles;
    }
  | {
      readonly kind: 'refused';
      readonly name: string;
      readonly problems: readonly [DataFilesProblem, ...DataFilesProblem[]];
    };

/** The files of each config of one repository, by the rules of datasets. */
export class DatasetFiles {
  readonly card: DatasetCard;
  /** One for each config of the card, in its order; a card with no config gives the one config `default`. */
  readonly configs: readonly ConfigFiles[];
  /** Of every refused config. */
  readonly problems: readonly DataFilesProblem[];
  /**
   * Data files that no config claims, in byte order. A refused config claims
   * its files too, so no file is here and in a problem. A file that a glob
   * passes over by its name, such as a hidden one, is not here either.
   */
  readonly undeclared: readonly string[];

  /** `DatasetCard.resolve` makes it, and has checked the paths. */
  constructor(card: DatasetCard, paths: readonly string[]) {
    // datasets/load.py:465-472.
    const configs =
      card.configs.length === 0
        ? [
            new DatasetConfig({
              name: 'default',
              dataDir: undefined,
              patterns: undefined,
            }),
          ]
        : card.configs;
    const found = configs.map((config) => ({
      name: config.name,
      ...findFiles(config, paths),
    }));
    const claimed = new Set(found.flatMap(({ claimed }) => claimed));
    const all = matchPattern('**', paths);
    this.card = card;
    this.configs = found.map(toConfigFiles);
    this.problems = found.flatMap(({ problems }) => problems);
    this.undeclared =
      all.kind === 'matched'
        ? all.files.filter((file) => isDataFile(file) && !claimed.has(file))
        : [];
  }

  config(name: string): ConfigFiles | undefined {
    return this.configs.find((config) => config.name === name);
  }
}

function findFiles(
  { name, dataDir, patterns }: DatasetConfig,
  paths: readonly string[],
): FoundFiles {
  // The skip rules of datasets count the parts of the whole pattern.
  const below = (pattern: string) =>
    dataDir === undefined ? pattern : `${dataDir}/${pattern}`;
  return patterns === undefined
    ? searchDataFiles(name, below, paths)
    : findDeclaredFiles(name, patterns, below, paths);
}

/** `DataFilesList.from_patterns` (datasets/data_files.py:614-629), but a glob with no file is a problem too. */
function findDeclaredFiles(
  config: string,
  patterns: DataFilesPatterns,
  below: (pattern: string) => string,
  paths: readonly string[],
): FoundFiles {
  const problems: DataFilesProblem[] = [];
  const splits = new Map(
    Array.from(patterns, ([split, each]) => {
      const files = each.flatMap((pattern) => {
        const matches = matchPattern(below(pattern), paths);
        if (matches.kind === 'unsupported') {
          problems.push({
            kind: 'unsupported-pattern',
            config,
            split,
            pattern,
          });
          return [];
        }
        const data = matches.files.filter(isDataFile);
        if (data.length === 0)
          problems.push({ kind: 'unmatched-pattern', config, split, pattern });
        return data;
      });
      return [split, files] as const;
    }),
  );
  return { splits, problems, claimed: [...splits.values()].flat() };
}

function toConfigFiles({
  name,
  splits,
  problems: [first, ...rest],
}: FoundFiles & { readonly name: string }): ConfigFiles {
  if (first !== undefined)
    return { kind: 'refused', name, problems: [first, ...rest] };
  const files = new Map<string, readonly [string, ...string[]]>();
  for (const [split, each] of splits)
    if (hasFiles(each)) files.set(split, each);
  return { kind: 'resolved', name, splits: files };
}
