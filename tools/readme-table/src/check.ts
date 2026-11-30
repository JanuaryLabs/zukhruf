import { join } from 'node:path';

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
