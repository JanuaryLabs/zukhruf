import { gitIn } from '../git.ts';
import { movedRefs } from '../moved-refs.ts';
import { Push } from '../push.ts';
import { readRefUpdates } from '../ref-update.ts';
import { Snapshots } from '../snapshot/snapshots.ts';
import type { Step } from '../step.ts';
import {
  type HookResult,
  type HookRun,
  StepRunner,
  type StepsResult,
} from './step-runner.ts';

interface PrePushRun extends HookRun {
  // The hook environment without the git variables of the repo, for tools.
  readonly toolEnvironment: NodeJS.ProcessEnv;
  // The name and the URL of the remote: the arguments of the hook.
  readonly remote: { readonly name: string; readonly url: string };
  // The standard input of the hook: one line for each ref update. It is bytes,
  // because the name of a ref need not be UTF-8.
  readonly input: Buffer;
}

// Runs the steps of a pre-push hook on the push. The snapshots that the steps
// open are deleted after the last step, also when a step fails or throws. When
// every step passed or skipped, each pushed ref must still name the object that
// git gave the hook: git can read the ref again after the hook, so a commit
// that another session made meanwhile could go out unjudged (ADR 0002).
export async function runPrePush(
  { root, hookEnvironment, toolEnvironment, print, remote, input }: PrePushRun,
  steps: readonly Step<Push>[],
): Promise<HookResult> {
  const runner = new StepRunner(print);
  const git = gitIn(root, hookEnvironment);
  let result: StepsResult;
  {
    await using snapshots = new Snapshots({
      hook: 'pre-push',
      root,
      git,
      toolEnvironment,
      notice: runner.notice,
      clock: globalThis,
    });
    const push = new Push({
      root,
      environment: hookEnvironment,
      snapshots,
      remote,
      updates: await readRefUpdates(git, remote.name, input.toString()),
    });
    result = await runner.run(push, steps);
  }
  if (result.kind === 'failed') return result;
  // Read after the snapshots are deleted, as late as the hook can.
  const moved = await movedRefs(root, hookEnvironment, input);
  if (moved.length === 0) return result;
  return {
    kind: 'stopped',
    outcomes: result.outcomes,
    reason: `${new Intl.ListFormat('en-GB').format(moved)} moved while the hook ran: the steps judged what was there before; push again`,
  };
}
