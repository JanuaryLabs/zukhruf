import type { CommitMsg } from '../commit-message.ts';
import { StagedCommit } from '../commit.ts';
import { gitIn } from '../git.ts';
import { Repository } from '../repository.ts';
import { Snapshots } from '../snapshot/snapshots.ts';
import type { Step } from '../step.ts';
import { type HookRun, StepRunner, type StepsResult } from './step-runner.ts';

interface CommitMsgRun extends HookRun {
  // The hook environment without the git variables of the repo, for tools.
  readonly toolEnvironment: NodeJS.ProcessEnv;
  // The file that holds the message: the argument of the hook.
  readonly file: string;
}

// Runs the steps of a commit-msg hook on the message in `file` and on the
// staged commit: git runs the hook with the index of the commit in
// GIT_INDEX_FILE. The snapshots that the steps open are deleted after the
// last step, also when a step fails or throws.
export async function runCommitMsg(
  { root, hookEnvironment, toolEnvironment, print, file }: CommitMsgRun,
  steps: readonly Step<CommitMsg>[],
): Promise<StepsResult> {
  const runner = new StepRunner(print);
  await using snapshots = new Snapshots({
    hook: 'commit-msg',
    root,
    git: gitIn(root, hookEnvironment),
    toolEnvironment,
    notice: runner.notice,
    clock: globalThis,
  });
  const message = await new Repository(root, hookEnvironment).commitMessage(
    file,
  );
  const commit = new StagedCommit({
    root,
    environment: hookEnvironment,
    snapshots,
  });
  return await runner.run({ message, commit }, steps);
}
