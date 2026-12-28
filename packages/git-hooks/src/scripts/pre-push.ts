import { askedBy } from '../judged-push.ts';
import type { Push } from '../push.ts';
import { runPrePush } from '../run/pre-push.ts';
import type { Step } from '../step.ts';
import { Host } from './host.ts';

// What a repo's `.husky/pre-push.ts` calls. Git gives the hook the name and
// the URL of the remote as arguments, and one ref update on each line of the
// standard input.
export async function prePush(steps: readonly Step<Push>[]): Promise<void> {
  const host = new Host();
  const [name = '', url = ''] = host.arguments;
  const input = await host.input();
  const mark = host.mark(input, steps);
  // The steps judged these lines already, in the run that asks.
  if (host.hookEnvironment[askedBy] === mark) return;
  const result = await runPrePush(
    {
      root: host.root,
      hookEnvironment: host.hookEnvironment,
      toolEnvironment: await host.toolEnvironment(),
      print: (step, message) => host.print(step, message),
      remote: { name, url },
      input,
      process: {
        mark,
        isRunByRepeatablePush: () => host.isRunByRepeatablePush({ name, url }),
      },
    },
    steps,
  );
  if (result.kind === 'failed') host.stop('push stopped by the pre-push hook');
  if (result.kind === 'stopped') host.stop(result.reason);
  if (result.kind === 'sent') host.sent(result.message);
}
