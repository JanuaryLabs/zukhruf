import type { CommitMsg } from './commit-message.ts';
import { conventionalCommit } from './conventional-commit.ts';
import { type Outcome, Step } from './step.ts';

// Stops a commit that nx release reads as a breaking change (Conventional
// Commits 1.0.0), which it turns into a major version. The step asks the
// repo's own nx, so it judges the message as `nx release` of the repo does: a
// `!` before the ": " of the header, and `BREAKING CHANGE:` anywhere in the
// body. nx 23 does not read `BREAKING-CHANGE:`, the synonym of the spec, and
// makes no major version for it, so the step passes it.
export class NoBreakingChange extends Step<CommitMsg> {
  readonly name = 'breaking';

  async run({ message }: CommitMsg): Promise<Outcome> {
    const commit = await conventionalCommit(message);
    if (commit?.isBreaking !== true) return this.pass('no breaking change');
    return this.fail(
      [
        'nx release reads this message as a breaking change and makes a major',
        'version of it. This repo ships no breaking changes.',
        'Remove the "!" before the ": " of the subject, and "BREAKING CHANGE:"',
        'from the body.',
      ].join('\n'),
    );
  }
}
