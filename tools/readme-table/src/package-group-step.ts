import { posix } from 'node:path';

import { type Commit, type Outcome, Step } from '@zukhruf/git-hooks';

import { packageGroupDrift } from './packages-table.ts';

// nx migrate moves the packages that the Nx plugin's nx-migrations.packageGroup
// names (packages/nx/package.json). When a commit changes a package.json, a
// deletion included, the step checks the group of the staged tree against the
// staged packages that are not private, as the Packages table reads them.
export class PackageGroup extends Step<Commit> {
  readonly name = 'package-group';

  async run(commit: Commit): Promise<Outcome> {
    if (
      !(await commit.changes()).some(
        ({ path }) => posix.basename(path) === 'package.json',
      )
    )
      return this.skip('no staged package.json');
    const drift = await packageGroupDrift(await commit.tree());
    if (drift === undefined)
      return this.pass(
        'the Nx plugin moves each package that is not private with it',
      );
    return this.fail(drift);
  }
}
