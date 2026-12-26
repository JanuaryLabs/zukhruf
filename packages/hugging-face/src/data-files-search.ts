import { hasFiles, isDataFile } from './data-file.ts';
import { belowDataDir, matchPattern } from './data-files-pattern.ts';
import {
  type DataFilesProblem,
  dataFilesProblem,
} from './data-files-problem.ts';
import { isSplitName } from './split-name.ts';

/** What the patterns of a config, or its search, find. */
export interface FoundFiles {
  /** A split of the search can have no data file. */
  readonly splits: ReadonlyMap<string, readonly string[]>;
  readonly problems: readonly DataFilesProblem[];
  /** The data files that the config is about, also when it is refused. */
  readonly claimed: readonly string[];
}

/** What one rule of the search finds. */
interface Rule {
  /** Each file that a pattern of the rule matches, data file or not. */
  readonly matched: readonly string[];
  readonly splits: ReadonlyMap<string, readonly string[]>;
  readonly problems: readonly DataFilesProblem[];
}

// data_files.py:41-107, with {split} of the sharded files as `*`.
const SHARDS =
  'data/*-[0-9][0-9][0-9][0-9][0-9]-of-[0-9][0-9][0-9][0-9][0-9]*.*';

/** The builders `eval` and `harbor`, whose files are no tables. */
const OTHER_BUILDERS = [['**/*.eval'], ['**/task.toml', '**/instruction.md']];

const SPLIT_KEYWORDS: ReadonlyMap<string, readonly string[]> = new Map([
  ['train', ['train', 'training']],
  ['validation', ['validation', 'valid', 'dev', 'val']],
  ['test', ['test', 'testing', 'eval', 'evaluation']],
]);

const byKeyword = (patterns: (keyword: string) => readonly string[]) =>
  Array.from(
    SPLIT_KEYWORDS,
    ([split, keywords]) => [split, keywords.flatMap(patterns)] as const,
  );

/** The rules that give splits by name, in their order: split → patterns. */
const SPLIT_RULES = [
  byKeyword((keyword) => [
    `**/${keyword}/**`,
    `**/${keyword}[-._ 0-9]*/**`,
    `**/*[-._ 0-9]${keyword}/**`,
    `**/*[-._ 0-9]${keyword}[-._ 0-9]*/**`,
  ]),
  byKeyword((keyword) => [
    `**/${keyword}[-._ 0-9]*`,
    `**/*[-._ 0-9]${keyword}[-._ 0-9]*`,
  ]),
  [['train', ['**']]] as const,
];

/**
 * The files of a config with no `data_files`, as `_get_data_files_patterns` of
 * datasets finds them (`data_files.py:259-300`): the first rule that matches a
 * file wins, data file or not. A data file that it leaves out is a problem
 * (ADR 0005).
 */
export function searchDataFiles(
  config: string,
  dataDir: string | undefined,
  paths: readonly string[],
): FoundFiles {
  const everything = matchPattern(belowDataDir(dataDir, '**'), paths);
  // Only a data_dir can make a pattern of the search unsupported, and then `**` is so too.
  if (dataDir !== undefined && everything.kind === 'unsupported')
    return {
      splits: new Map(),
      problems: [
        dataFilesProblem({ kind: 'unsupported-data-dir', config, dataDir }),
      ],
      claimed: [],
    };
  const all = everything.kind === 'matched' ? everything.files : [];
  const find = (patterns: readonly string[]) =>
    patterns.flatMap((pattern) => {
      const matches = matchPattern(belowDataDir(dataDir, pattern), all);
      return matches.kind === 'matched' ? matches.files : [];
    });

  const claimed = all.filter(isDataFile);
  const winner = rules(config, find).find(({ matched }) => matched.length > 0);
  const placed = new Set(winner?.matched);
  const unplaced = claimed.filter((file) => !placed.has(file));
  const problems = [...(winner?.problems ?? [])];
  if (hasFiles(unplaced))
    problems.push(
      dataFilesProblem({ kind: 'unplaced-files', config, files: unplaced }),
    );
  if (problems.length === 0 && claimed.length === 0)
    problems.push(dataFilesProblem({ kind: 'no-data-files', config }));
  const splits = Array.from(
    winner?.splits ?? [],
    ([split, files]) => [split, files.filter(isDataFile)] as const,
  );
  return { splits: new Map(splits), problems, claimed };
}

function* rules(
  config: string,
  find: (patterns: readonly string[]) => readonly string[],
): Generator<Rule> {
  yield shardsRule(config, find([SHARDS]));
  for (const patterns of OTHER_BUILDERS) {
    const matched = find(patterns).toSorted(byBytes);
    yield {
      matched,
      splits: new Map(),
      problems: hasFiles(matched)
        ? [
            dataFilesProblem({
              kind: 'unsupported-files',
              config,
              files: matched,
            }),
          ]
        : [],
    };
  }
  for (const rule of SPLIT_RULES) {
    const splits = new Map(
      rule.map(([split, patterns]) => [split, find(patterns)] as const),
    );
    yield { matched: [...splits.values()].flat(), splits, problems: [] };
  }
}

/** `data/<split>-NNNNN-of-NNNNN*.*`, with any name of a split. */
function shardsRule(config: string, matched: readonly string[]): Rule {
  const bySplit = Map.groupBy(matched, shardSplit);
  const others = [...bySplit.keys()]
    .filter((split) => !SPLIT_KEYWORDS.has(split))
    .sort(byBytes);
  const splits = new Map<string, readonly string[]>();
  for (const split of [...SPLIT_KEYWORDS.keys(), ...others]) {
    const files = bySplit.get(split);
    if (files !== undefined) splits.set(split, files);
  }
  return {
    matched,
    splits,
    problems: matched
      .map((file) => ({ file, split: shardSplit(file) }))
      .filter(({ split }) => !isSplitName(split))
      .map((refused) =>
        dataFilesProblem({ kind: 'refused-split-name', config, ...refused }),
      ),
  };
}

/** The name before the last shard number, as `string_to_dict` of datasets reads it: its last class is `[0-9]*`. */
function shardSplit(file: string): string {
  const name = file.slice(file.lastIndexOf('/') + 1);
  return /^(.*)-\d{5}-of-\d{4}/s.exec(name)?.[1] ?? '';
}

function byBytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}
