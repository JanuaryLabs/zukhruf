import { type Commit, type Outcome, Step } from '@zukhruf/git-hooks';

import {
  MIGRATIONS,
  NX_README,
  migrationVersionsDrift,
  migrationsTableDrift,
} from './migrations-table.ts';

// A new migration ships with its row in the Nx plugin's README (#7513). When
// a commit changes packages/nx/migrations.json or packages/nx/README.md, a
// deletion included, the step checks the staged README's migrations table
// against the staged migrations, and the version of each staged migration.
export class MigrationsTable extends Step<Commit> {
  readonly name = 'migrations-table';

  async run(commit: Commit): Promise<Outcome> {
    if (!(await commit.touches([MIGRATIONS, NX_README])))
      return this.skip(`no staged ${MIGRATIONS} or ${NX_README}`);
    const tree = await commit.tree();
    const drifts = [
      await migrationsTableDrift(tree),
      await migrationVersionsDrift(tree, commit.installRoot),
    ].filter((drift) => drift !== undefined);
    if (drifts.length > 0) return this.fail(drifts.join('\n'));
    return this.pass(
      'the README migrations table lists each migration, each released one keeps its version, and no new one has a version',
    );
  }
}
