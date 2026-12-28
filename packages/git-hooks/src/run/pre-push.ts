import { gitIn } from '../git.ts';
import { JudgedPush } from '../judged-push.ts';
import { Push } from '../push.ts';
import { type PushedRef, PushedRefs } from '../pushed-refs.ts';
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
  // Whether a `git push` runs the hook that can be sent again by the shas of
  // the input. Without it, as when a test runs the steps, no push runs them.
  readonly process?: {
    // What this run and the run that it asks for have in common, and no other.
    readonly mark: string;
    readonly isRunByRepeatablePush: () => Promise<boolean>;
  };
}

// What a pre-push hook gave. `sent`: every step passed or skipped, and the hook
// sent the judged commits itself, so git's own send must not run.
export type PushResult =
  | HookResult
  | {
      readonly kind: 'sent';
      readonly outcomes: StepsResult['outcomes'];
      readonly message: string;
    };

const list = new Intl.ListFormat('en-GB');

// Runs the steps of a pre-push hook on the push. The snapshots that the steps
// open are deleted after the last step, also when a step fails or throws. When
// every step passed or skipped, each pushed ref must still name the object that
// git gave the hook: git can read the ref again after the hook, so a commit
// that another session made meanwhile could go out unjudged (ADR 0002). When a
// ref moved, here or on the remote, the hook sends the judged objects itself
// and stops git's own send, or stops the push when that is not safe.
export async function runPrePush(
  {
    root,
    hookEnvironment,
    toolEnvironment,
    print,
    remote,
    input,
    process,
  }: PrePushRun,
  steps: readonly Step<Push>[],
): Promise<PushResult> {
  const runner = new StepRunner(print);
  const git = gitIn(root, hookEnvironment);
  const pushed = new PushedRefs({
    root,
    environment: hookEnvironment,
    remote,
    input,
  });
  const tracked = await pushed.tracked();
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
  const refs = await pushed.now(tracked);
  const movedHere = refs.filter((ref) => ref.movedHere);
  const movedThere = refs.filter((ref) => ref.movedThere);
  if (movedHere.length === 0 && movedThere.length === 0) return result;
  const { outcomes } = result;
  const moved = `${list.format([
    ...new Set(movedHere.map(({ localRef }) => localRef)),
    ...movedThere.map(({ remoteRef }) => `${remoteRef} of the remote`),
  ])} moved while the hook ran`;
  const stopped = (reason = ''): HookResult => ({
    kind: 'stopped',
    outcomes,
    reason:
      `${moved}: the steps judged what was there before; push again\n${reason}`.trimEnd(),
  });
  const judge = (latest: readonly PushedRef[]) =>
    new JudgedPush({
      root,
      environment: hookEnvironment,
      remote,
      input,
      refs: latest,
    });
  const judged = judge(refs);
  const repeatable =
    process !== undefined &&
    (await judged.isRepeatable()) &&
    (await process.isRunByRepeatablePush());
  // Git itself refuses to update a remote branch that moved.
  if (!repeatable) return movedHere.length === 0 ? result : stopped();
  const refusal = await judged.refusalOfOtherHooks(process.mark);
  if (refusal !== undefined) return stopped(refusal);
  // The other hooks can run for long, and the owner can take a commit back then.
  const latest = judge(await pushed.now(tracked));
  if (!(await latest.isRepeatable())) return stopped();
  const sending = await latest.send();
  if (sending.kind === 'refused') return stopped(sending.reason);
  const newer =
    movedHere.length === 0 ? '' : ', and newer commits go with the next push';
  return {
    kind: 'sent',
    outcomes,
    message: `${sending.message}; ${moved}${newer}; git reports a failed push, because the hook stopped git's own send`,
  };
}
