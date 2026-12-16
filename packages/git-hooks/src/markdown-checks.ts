import type { Commit } from './commit.ts';
import { lint, lintFailure } from './lint.ts';
import { type Outcome, Step } from './step.ts';
import { matches } from './tree.ts';

const MARKDOWN = ['**/*.md'];

// Lints each staged markdown file, with the commit's own ESLint and config in
// the snapshot of the staged commit, and changes nothing. Root docs, such as
// docs/, GLOSSARY.md and README.md, belong to no project, so a lint of the
// projects never reads them; the commit stops here instead. A file that no
// config lints passes.
export class MarkdownChecks extends Step<Commit> {
  readonly name = 'markdown';

  async run(commit: Commit): Promise<Outcome> {
    const staged = (await commit.changes())
      .filter(
        (entry) =>
          entry.change !== 'deleted' &&
          entry.kind === 'file' &&
          matches(entry.path, MARKDOWN),
      )
      .map(({ path }) => path);
    if (staged.length === 0) return this.skip('no markdown file is staged');

    const result = await lint(
      await commit.snapshot({ packages: true }),
      staged,
    );
    if (result.kind === 'unrunnable') return this.fail(result.reason);
    if (result.errors.length === 0)
      return this.pass(
        `${staged.length} staged markdown file${staged.length === 1 ? '' : 's'} lint${staged.length === 1 ? 's' : ''} clean`,
      );
    return this.fail(
      lintFailure('A staged markdown file breaks the lint:', result.errors),
    );
  }
}
