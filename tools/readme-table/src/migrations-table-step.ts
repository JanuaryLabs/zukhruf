import { type Commit, type Outcome, Step } from '@zukhruf/git-hooks';

import {
  MIGRATIONS,
  NX_README,
  migrationsTableDrift,
} from './migrations-table.ts';

// A new migration ships with its row in the Nx plugin's README (#7513). When
// a commit changes packages/nx/migrations.json or packages/nx/README.md, a
// deletion included, the step checks the staged README's migrations table
// against the staged migrations.
export class MigrationsTable extends Step<Commit> {
  readonly name = 'migrations-table';

  async run(commit: Commit): Promise<Outcome> {
    if (!(await commit.touches([MIGRATIONS, NX_README])))
      return this.skip(`no staged ${MIGRATIONS} or ${NX_README}`);
    const drift = await migrationsTableDrift(await commit.tree());
    if (drift === undefined)
      return this.pass('the README migrations table lists each migration');
    return this.fail(drift);
  }
}
