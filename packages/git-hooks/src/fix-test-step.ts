import { posix } from 'node:path';

import { containsPath } from '@zukhruf/fs';

import type { CommitMsg } from './commit-message.ts';
import { conventionalCommit } from './conventional-commit.ts';
import { shippedPaths } from './shipped-paths.ts';
import { type Outcome, Step } from './step.ts';

// Stops a `fix` commit that changes the shipped source of a published package
// but stages no test of that package, so each fix lands with the test that
// reproduces its bug. Source is a shipped path under the project's source
// folder, so a fix that only moves a dependency of the package.json needs no
// test. A test of the package is a staged path, not a deleted one, that the
// project's test target reads and its build does not (ADR 0012). A package
// whose project has no test target cannot carry a test, so the step asks none
// of it.
export class FixTest extends Step<CommitMsg> {
  readonly name = 'fix-test';

  async run({ message, commit }: CommitMsg): Promise<Outcome> {
    const parsed = await conventionalCommit(message);
    if (parsed?.type !== 'fix') return this.pass('no fix commit');
    const shipped = await shippedPaths(commit);
    if (shipped === undefined) return this.pass('no shipped file');
    const deleted = new Set(
      (await commit.changes())
        .filter(({ change }) => change === 'deleted')
        .map(({ path }) => path),
    );
    const untested: string[] = [];
    const untestable: string[] = [];
    for (const {
      packageName,
      root,
      sourceRoot,
      paths,
      tests,
    } of shipped.packages) {
      const source = paths.filter((path) => containsPath(sourceRoot, path));
      if (source.length === 0) continue;
      if (tests === null) {
        untestable.push(packageName);
        continue;
      }
      if (tests.some((path) => !deleted.has(path))) continue;
      untested.push(
        `fix commit changes shipped source of ${packageName} (${source.map((path) => posix.relative(root, path)).join(', ')}) but stages no test of ${packageName}.`,
      );
    }
    if (untested.length > 0)
      return this.fail(
        `${untested.map((sentence, index) => `${index === 0 ? 'a' : 'A'} ${sentence}`).join(' ')} Stage the test that reproduces the bug.`,
      );
    if (untestable.length > 0)
      return this.pass(
        `no test target can test ${new Intl.ListFormat('en-GB').format(untestable)}, so the fix needs no test`,
      );
    return this.pass('each package with shipped source stages a test');
  }
}
