import { posix } from 'node:path';

import type {
  DataFilesProblem,
  DatasetCard,
  DatasetConfig,
  DatasetFiles,
} from '@zukhruf/hugging-face';

/** The parts of a retrieval dataset that a config holds, by its name (ranking ADR 0015). */
export type Part = 'corpus' | 'queries' | 'qrels';

/** A split of a config that names a file. */
export type Claim = {
  readonly part: Part;
  readonly config: string;
  /** undefined for the configs with no subset. */
  readonly subset: string | undefined;
  readonly split: string;
  /** The config has no other split, so a reader takes this one for any split. */
  readonly isOnly: boolean;
};

/**
 * The one split of a queries config whose file every split shares, as
 * mteb/scifact names it.
 */
export const SHARED = 'queries';

/** The wildcards of fsspec's glob: a path with one names no file to write. */
export const GLOB = /[*?[]/;

const PARTS = [
  { part: 'corpus', name: /^(?:(.+)-)?corpus$/ },
  { part: 'queries', name: /^(?:query|(?:(.+)-)?queries)$/ },
  { part: 'qrels', name: /^(?:default|(?:(.+)-)?qrels)$/ },
] as const satisfies readonly { readonly part: Part; readonly name: RegExp }[];

/**
 * The files that the configs of a retrieval dataset name, among the files on
 * the disk and each file that the card names and that is not there yet.
 * `write` makes one of the folder as it is, and one of the folder as it will
 * be, and compares them (ranking ADR 0027).
 */
export class NamedFiles {
  readonly card: DatasetCard;
  readonly onDisk: ReadonlySet<string>;
  /** Of the configs of a retrieval dataset alone. */
  readonly problems: readonly DataFilesProblem[];
  readonly #datasets = new Map<string, DatasetFiles>();
  readonly #claims = new Map<string, Claim[]>();

  constructor(card: DatasetCard, onDisk: ReadonlySet<string>) {
    this.card = card;
    this.onDisk = onDisk;
    const configs = card.configs.flatMap((config) =>
      PARTS.flatMap(({ part, name }) => {
        const match = name.exec(config.name);
        return match === null ? [] : [{ config, part, subset: match[1] }];
      }),
    );
    // A glob, and the search of a config with no data_files, find only files
    // that are there, and not one that a config names before a write makes it.
    const there = card.resolve(onDisk);
    const named = card.resolve([
      ...onDisk,
      ...configs.flatMap(({ config }) => literalPaths(config)),
    ]);
    const problems: DataFilesProblem[] = [];
    for (const { config, part, subset } of configs) {
      const dataset = hasOnlyPaths(config) ? named : there;
      this.#datasets.set(config.name, dataset);
      const files = dataset.config(config.name);
      if (files?.kind === 'refused') problems.push(...files.problems);
      if (files?.kind !== 'resolved') continue;
      for (const [split, paths] of files.splits)
        for (const path of paths) {
          const claims = this.#claims.get(path) ?? [];
          claims.push({
            part,
            config: config.name,
            subset,
            split,
            isOnly: files.splits.size === 1,
          });
          this.#claims.set(path, claims);
        }
    }
    this.problems = problems;
  }

  /** The files of the config, with those that it names and that are not there yet. */
  dataset(config: string): DatasetFiles | undefined {
    return this.#datasets.get(config);
  }

  get paths(): readonly string[] {
    return [...this.#claims.keys()];
  }

  claims(path: string): readonly Claim[] {
    return this.#claims.get(path) ?? [];
  }

  /**
   * Whether more splits than one read the queries file. A reader takes the only
   * split of a config for any split, so its name says nothing, unless the file
   * lies where `write` puts the queries of that split alone.
   */
  isShared(path: string): boolean {
    const [claim, ...others] = this.claims(path);
    if (claim === undefined) return false;
    return (
      others.length > 0 ||
      claim.split === SHARED ||
      (claim.isOnly && path !== this.#ownPath(claim))
    );
  }

  #ownPath({ config, subset, split }: Claim): string {
    return below(this.card.config(config), splitPath('queries', subset, split));
  }
}

function hasOnlyPaths({ patterns }: DatasetConfig): boolean {
  return (
    patterns !== undefined &&
    [...patterns.values()].flat().every((path) => !GLOB.test(path))
  );
}

function literalPaths(config: DatasetConfig): readonly string[] {
  return [...(config.patterns?.values() ?? [])]
    .flat()
    .filter((path) => !GLOB.test(path))
    .map((path) => below(config, path));
}

/** The path that `write` gives the file of one split alone. */
export function splitPath(
  kind: 'qrels' | 'queries',
  subset: string | undefined,
  split: string,
): string {
  return posix.join(kind, subset ?? '', `${split}.parquet`);
}

/** The path of the config's file relative to the root of the dataset. */
export function below(config: DatasetConfig | undefined, path: string): string {
  return posix.join(config?.dataDir ?? '', path);
}
