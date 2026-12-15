import { readFile, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';

import { TemporaryFiles } from '@zukhruf/fs';

import type { StagedCommit } from './commit.ts';

// One project of the repo's nx release group, with the changed paths of the
// commit that it ships.
export interface ShippedPaths {
  readonly project: string;
  readonly paths: readonly string[];
}

// The worker beside this module: a .ts file when the package runs from its
// source, a .js file when it runs from dist.
const worker = join(
  import.meta.dirname,
  `shipped-paths-worker${extname(import.meta.filename)}`,
);

// The changed paths of the staged commit that a published package ships,
// grouped by project, sorted by project and path. A path ships when nx counts
// it as an input of the build target of the project that owns it, and that
// project is in a release group of the repo's nx release config. A deleted
// path counts when the build read it, because deleting it changes the
// package. nx runs in the snapshot of the staged commit, with its packages
// (ADR 0012), so it judges the commit, not the working tree.
export async function shippedPaths(
  commit: StagedCommit,
): Promise<readonly ShippedPaths[]> {
  const changes = await commit.changes();
  if (changes.length === 0) return [];
  const snapshot = await commit.snapshot({ packages: true });
  await using files = await new TemporaryFiles().directory(
    'git-hooks-shipped-',
  );
  const request = join(files.path, 'request.json');
  const result = join(files.path, 'result.json');
  await writeFile(request, JSON.stringify(changes.map(({ path }) => path)));
  const run = await snapshot.run(process.execPath, [worker, request, result]);
  if (run.status !== 0)
    throw new Error(
      `nx could not tell which staged paths a published package ships (exit ${run.status}):\n${run.stderr.trimEnd()}`,
    );
  const shipped: unknown = JSON.parse(await readFile(result, 'utf8'));
  if (!Array.isArray(shipped) || !shipped.every(isShippedPaths))
    throw new TypeError(
      `the worker wrote a result that is not known: ${JSON.stringify(shipped)}`,
    );
  return shipped;
}

function isShippedPaths(value: unknown): value is ShippedPaths {
  return (
    typeof value === 'object' &&
    value !== null &&
    'project' in value &&
    typeof value.project === 'string' &&
    'paths' in value &&
    Array.isArray(value.paths) &&
    value.paths.every((path: unknown) => typeof path === 'string')
  );
}
