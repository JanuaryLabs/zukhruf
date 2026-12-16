import { posix } from 'node:path';

import type { Commit } from './commit.ts';
import { lint, lintFailure } from './lint.ts';
import { type Outcome, Step } from './step.ts';

// The package.json of the project that holds `path`: the nearest one up its
// folders among the manifests of the staged tree.
function manifestOf(
  path: string,
  manifests: ReadonlySet<string>,
): string | null {
  let folder = posix.dirname(path);
  for (;;) {
    const candidate =
      folder === '.' ? 'package.json' : `${folder}/package.json`;
    if (manifests.has(candidate)) return candidate;
    if (folder === '.') return null;
    folder = posix.dirname(folder);
  }
}

// Lints the staged package.json of each project that the commit touches, a
// deletion included, with the commit's own ESLint and config in the snapshot
// of the staged commit, and changes nothing. A dependency rule such as
// dependency-checks reports on package.json, so linting only the staged
// source files never runs it; the commit stops here instead of CI after a
// push.
export class DependencyChecks extends Step<Commit> {
  readonly name = 'dependencies';

  async run(commit: Commit): Promise<Outcome> {
    const tree = await commit.tree();
    const all = new Set(
      tree.entries(['**/package.json']).map(({ path }) => path),
    );
    const manifests = new Set<string>();
    for (const { path } of await commit.changes()) {
      const manifest = manifestOf(path, all);
      if (manifest !== null) manifests.add(manifest);
    }
    if (manifests.size === 0) return this.skip('no project is touched');

    const result = await lint(await commit.snapshot({ packages: true }), [
      ...manifests,
    ]);
    if (result.kind === 'unrunnable') return this.fail(result.reason);
    if (result.errors.length === 0)
      return this.pass(
        `the package.json of ${manifests.size} touched project${manifests.size === 1 ? '' : 's'} lints clean`,
      );
    return this.fail(
      lintFailure(
        'The package.json of a touched project breaks the lint:',
        result.errors,
      ),
    );
  }
}
