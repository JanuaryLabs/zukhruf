/** split → paths and globs. Never empty: `data_files: []` and `path: []` are a RefusedCardError. */
export type DataFilesPatterns = ReadonlyMap<
  string,
  readonly [string, ...string[]]
>;

/** One entry of `configs`. */
export class DatasetConfig {
  /** `config_name`. */
  readonly name: string;
  /** `data_dir`; the patterns are relative to it. */
  readonly dataDir: string | undefined;
  /** `data_files`. undefined: the key is absent or has no value, so the search finds the files. */
  readonly patterns: DataFilesPatterns | undefined;

  /** `DatasetCard` makes the configs of a card. */
  constructor({
    name,
    dataDir,
    patterns,
  }: {
    readonly name: string;
    readonly dataDir: string | undefined;
    readonly patterns: DataFilesPatterns | undefined;
  }) {
    this.name = name;
    this.dataDir = dataDir;
    this.patterns = patterns;
  }
}
