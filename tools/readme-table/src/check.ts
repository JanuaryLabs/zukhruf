// The check target is not cached (project.json "cache": false): it reads the
// git index (git show :README.md, git ls-files), and Nx keys a task on the
// files of the working tree, so a cached pass could answer for an index that
// the key never saw (#7102).
import { join } from 'node:path';

import {
  migrationVersionsDrift,
  migrationsTableDrift,
} from './migrations-table.ts';
import {
  STALE,
  generatedReadme,
  indexFiles,
  indexed,
  packageGroupDrift,
} from './packages-table.ts';

const workspace = process.cwd();
const readme = await indexed(workspace, 'README.md');
const files = await indexFiles(workspace);

const generated = await generatedReadme(
  files,
  readme,
  join(workspace, 'README.md'),
);

if (generated !== readme) {
  console.error(STALE);
  process.exitCode = 1;
}

const drift = await packageGroupDrift(files);
if (drift !== undefined) {
  console.error(drift);
  process.exitCode = 1;
}

const migrations = await migrationsTableDrift(files);
if (migrations !== undefined) {
  console.error(migrations);
  process.exitCode = 1;
}

const versions = await migrationVersionsDrift(files, workspace);
if (versions !== undefined) {
  console.error(versions);
  process.exitCode = 1;
}
