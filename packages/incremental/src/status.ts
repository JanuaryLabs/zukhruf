import type { StageFailedError } from './stage-failed-error.ts';
import type { RelativePath, Stage } from './stage.ts';

export type Change = 'modified' | 'deleted' | 'new';

/** Why a stage is stale. */
export type Reason =
  | { readonly kind: 'never-run' }
  | { readonly kind: 'definition' }
  | {
      readonly kind: 'module';
      readonly path: RelativePath;
      readonly change: Change;
    }
  /**
   * A package that the closure reaches now and the lock does not have.
   * `after` is the sha256 of its installed bytes, `version` its version now.
   */
  | {
      readonly kind: 'package';
      readonly name: string;
      readonly change: 'new';
      readonly after: string;
      readonly version: string;
    }
  /** A package that the closure no longer reaches: `before` is the lock's fingerprint of it. */
  | {
      readonly kind: 'package';
      readonly name: string;
      readonly change: 'deleted';
      readonly before: string;
    }
  /**
   * A package with other installed bytes: `before` and `after` are their
   * sha256, `version` the version installed now, for people.
   */
  | {
      readonly kind: 'package';
      readonly name: string;
      readonly change: 'modified';
      readonly before: string;
      readonly after: string;
      readonly version: string;
    }
  | {
      readonly kind: 'untracked-code';
      readonly module: string;
      /** The source text of the request: the specifier, the expression of an import(), or the call that requires. */
      readonly specifier: string;
      readonly why: 'dynamic' | 'unresolved' | 'not-a-file' | 'require';
    }
  /** A module that Node runs as CommonJS: the package follows only ESM loads. */
  | {
      readonly kind: 'untracked-code';
      readonly module: string;
      readonly why: 'commonjs';
    }
  | {
      readonly kind: 'input';
      readonly path: RelativePath;
      readonly change: Change;
    }
  | {
      readonly kind: 'output';
      readonly path: RelativePath;
      readonly change: Change;
    }
  | { readonly kind: 'upstream'; readonly stage: string };

export type Reasons = readonly [Reason, ...Reason[]];

export type Status =
  | { readonly state: 'up-to-date' }
  | { readonly state: 'stale'; readonly reasons: Reasons };

/** One stage of a plan, in run order. */
export type PlanStep =
  | {
      readonly action: 'skip';
      readonly stage: string;
      readonly trigger: Stage['trigger'];
    }
  | {
      readonly action: 'run';
      readonly stage: string;
      readonly trigger: Stage['trigger'];
      readonly reasons: Reasons;
    }
  /** A manual stage that is not a target: shown, never run. */
  | {
      readonly action: 'hold';
      readonly stage: string;
      readonly trigger: 'manual';
      readonly status: Status;
    };

/** Targets by name. No targets: every automatic stage. */
export type Selection = {
  readonly targets?: readonly [string, ...string[]];
};

/** What a run takes under each failure policy. */
export type RunOptions = Selection & { readonly signal?: AbortSignal };

/**
 * What a run does after a stage failed. `stop` starts no other stage.
 * `keep-going` runs each stage that has no failed stage upstream (ADR 0014).
 */
export type FailurePolicy = 'stop' | 'keep-going';

/** One item of the stream that a run gives. */
export type RunEvent =
  | { readonly type: 'skip'; readonly stage: string }
  | {
      readonly type: 'start';
      readonly stage: string;
      readonly reasons: Reasons;
    }
  | { readonly type: 'done'; readonly stage: string }
  | { readonly type: 'cutoff'; readonly stage: string };

/** One item of the stream that a `keep-going` run gives. */
export type KeepGoingEvent =
  | RunEvent
  | {
      readonly type: 'failed';
      readonly stage: string;
      readonly error: StageFailedError;
    }
  /** The stage did not start: `failed` names each failed stage upstream of it, in run order. */
  | {
      readonly type: 'upstream-failed';
      readonly stage: string;
      readonly failed: readonly [string, ...string[]];
    };
