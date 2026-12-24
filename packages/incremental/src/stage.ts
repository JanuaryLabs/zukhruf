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
  /** What the stage is for this run, to key partial progress by (ADR 0012). */
  readonly identity: StageIdentity;
};

/**
 * A stage whose code is tracked has a fingerprint, "sha256:" and 64 hex
 * digits: of its definition, code identity and inputs, as the lock entry that
 * the run writes records them. A stage that keeps partial progress keys it by
 * this value, so a changed stage never reuses it. A stage with untracked code
 * has none, so it keeps no partial progress.
 */
export type StageIdentity =
  | { readonly kind: 'tracked'; readonly fingerprint: string }
  | { readonly kind: 'untracked' };

/**
 * What happens to a stage's outputs when they are no longer declared:
 * `delete` when they are free to make again, `retain` when they are not. Only
 * a prune deletes (ADR 0013).
 */
export type RemovalPolicy = 'delete' | 'retain';

type StageFields = {
  /** Unique in the pipeline. */
  readonly name: string;
  readonly removalPolicy: RemovalPolicy;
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
