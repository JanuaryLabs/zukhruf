/** A JSON value. A definition is hashed as canonical JSON (sorted keys, no spaces). */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

/** A file or folder path, relative to the root, with "/" on every OS. The disk says whether it is a file or a folder. */
export type RelativePath = string;

/** The files that fs.glob matches, less its exclude patterns. No match is a valid, empty input. */
export type Glob = {
  readonly glob: string;
  readonly exclude?: readonly string[];
};

export type Input = RelativePath | Glob;
export type Output = RelativePath;

/** What a stage's run gets. */
export type StageContext = {
  readonly signal: AbortSignal;
  /** The input files that the package fingerprinted for this run, absolute, sorted. */
  readonly inputs: readonly string[];
};

type StageFields = {
  /** Unique in the pipeline. */
  readonly name: string;
  readonly inputs: readonly Input[];
  readonly outputs: readonly Output[];
  readonly definition: JsonValue;
  readonly code: readonly [URL, ...URL[]];
  run(context: StageContext): Promise<void>;
};

/** Runs when it is stale and selected: a target, or upstream of a target. */
export type AutomaticStage = StageFields & { readonly trigger: 'automatic' };
/** Runs only when it is a target. When it is not, its outputs are read as they are. */
export type ManualStage = StageFields & { readonly trigger: 'manual' };

export type Stage = AutomaticStage | ManualStage;
