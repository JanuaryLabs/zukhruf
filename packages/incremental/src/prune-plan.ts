import type { RelativePath } from './stage.ts';

/** Prunable stages by name. No targets: every prunable stage. */
export type PruneSelection = {
  readonly targets?: readonly [string, ...string[]];
};

/**
 * One recorded file that is on the disk and that its stage no longer declares.
 * When an earlier prune was killed or failed while it held the file, `path` is
 * the name that this prune gave it, `.prune-…` in the same folder. Such a file
 * is decided as the one that it was, and is listed also when it is declared.
 */
export type PruneFile =
  | { readonly action: 'delete'; readonly path: RelativePath }
  | {
      readonly action: 'leave';
      readonly path: RelativePath;
      /** The lock has no record of its bytes: an edit, a run that failed after it wrote, or a link that leads to nothing, to a folder, or cannot be followed. Or its folder may not be entered, or has a name that is not UTF-8. */
      readonly why: 'modified';
    }
  | {
      readonly action: 'leave';
      readonly path: RelativePath;
      /** A symbolic link puts it outside the root. */
      readonly why: 'outside';
    }
  | {
      readonly action: 'leave';
      readonly path: RelativePath;
      readonly why: 'used';
      /** The first stage by name that uses the file. */
      readonly by: string;
    };

/** One prunable stage. */
export type PruneStep = {
  readonly stage: string;
  /** Whether the stage's entry leaves the lock. That of a declared stage stays. */
  readonly entry: 'forget' | 'keep';
} & (
  | { readonly policy: 'delete'; readonly files: readonly PruneFile[] }
  | {
      readonly policy: 'retain';
      /** The files on the disk, which stay. */
      readonly retained: readonly RelativePath[];
    }
);

/** One item of the stream that a prune gives. */
export type PruneEvent =
  /** A file was deleted, or left with its reason. */
  | { readonly type: 'file'; readonly stage: string; readonly file: PruneFile }
  /** The policy is `retain` and the stage has files on the disk: they stay. */
  | { readonly type: 'retain'; readonly stage: string }
  /** The stage's entry left the lock. */
  | { readonly type: 'forget'; readonly stage: string };

/** What a prune would do, by stage name, read from the lock and the files. */
export class PrunePlan {
  readonly steps: readonly PruneStep[];

  constructor(steps: readonly PruneStep[]) {
    this.steps = steps;
  }

  toJSON(): { readonly steps: readonly PruneStep[] } {
    return { steps: this.steps };
  }

  /** One line for each file, and one for each entry that goes. */
  toString(): string {
    return this.steps.flatMap(linesOf).join('\n');
  }
}

function linesOf(step: PruneStep): string[] {
  const files =
    step.policy === 'retain'
      ? step.retained.map((path) => `retain "${path}"`)
      : step.files.map(textOf);
  return [...files, ...(step.entry === 'forget' ? ['forget'] : [])].map(
    (line) => `${step.stage}: ${line}`,
  );
}

function textOf(file: PruneFile): string {
  if (file.action === 'delete') return `delete "${file.path}"`;
  return `leave "${file.path}": ${whyText(file)}`;
}

function whyText(
  file: Extract<PruneFile, { readonly action: 'leave' }>,
): string {
  switch (file.why) {
    case 'used':
      return `used by "${file.by}"`;
    case 'outside':
      return 'outside the root';
    case 'modified':
      return 'modified';
  }
}
