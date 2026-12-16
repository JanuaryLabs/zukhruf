import type { Commit } from './commit.ts';
import { lint, lintFailure } from './lint.ts';
import { type Outcome, Step } from './step.ts';
import { matches } from './tree.ts';

const WORKFLOWS = ['.github/**/*.yml', '.github/**/*.yaml'];

// Lints each staged workflow and action under .github, with the commit's own
// ESLint and config in the snapshot of the staged commit, and changes
// nothing. No project holds .github, so a lint of the projects never reads
// these files; the commit stops here instead of CI after a push.
export class WorkflowChecks extends Step<Commit> {
  readonly name = 'workflows';

  async run(commit: Commit): Promise<Outcome> {
    const staged = (await commit.changes())
      .filter(
        (entry) =>
          entry.change !== 'deleted' &&
          entry.kind === 'file' &&
          matches(entry.path, WORKFLOWS),
      )
      .map(({ path }) => path);
    if (staged.length === 0) return this.skip('no workflow is staged');

    const result = await lint(
      await commit.snapshot({ packages: true }),
      staged,
    );
    if (result.kind === 'unrunnable') return this.fail(result.reason);
    if (result.errors.length === 0)
      return this.pass(
        `${staged.length} staged workflow${staged.length === 1 ? '' : 's'} lint${staged.length === 1 ? 's' : ''} clean`,
      );
    return this.fail(
      lintFailure('A staged workflow breaks the lint:', result.errors),
    );
  }
}
