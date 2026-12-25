// The types of the package that the declarations of both entries use: each
// entry exports them, so a host that imports one entry can name them.
export type {
  Branch,
  BranchCommit,
  UpstreamAdvance,
  UpstreamMerge,
} from './branch-commit.ts';
export type { CommitMessage, CommitMsg, Trailer } from './commit-message.ts';
export type {
  Commit,
  CommitOptions,
  Generated,
  StagedCommit,
  StagedCommitOptions,
} from './commit.ts';
export type { RunGit } from './git.ts';
export type { Push, PushOptions } from './push.ts';
export type { RefLine, RefUpdate } from './ref-update.ts';
export type {
  PackagedSnapshot,
  PrivateSnapshot,
  ProcessResult,
  RunOptions,
  Snapshot,
} from './snapshot/snapshot.ts';
export type {
  HookKind,
  PrivateSnapshotClone,
  SnapshotClone,
  Snapshots,
  SnapshotsOptions,
} from './snapshot/snapshots.ts';
export type { Outcome } from './step.ts';
export type { DiffEntry, Tree, TreeEntry } from './tree.ts';
