import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, join, posix, resolve } from 'node:path';

import { isErrno } from '@zukhruf/fs';

import { Lockfile } from '../npm/lockfile.ts';

// Gives the clone in `folder` the package.json of each folder beside the repo
// at `root` that a lockfile of `projects` links, such as context-compiler's
// workspaces `../elt/packages/*`, at the same path from the clone as from the
// repo. npm reads only that file of a link target to write its lockfile entry,
// so `npm install --package-lock-only` in the clone keeps each such link, as
// it does in the repo (#7579). The files are copies: a write in the clone,
// such as the node_modules that `linkPackages` makes in each workspace, never
// reaches the other checkout. The clone is the one folder in its temporary
// folder, so only a folder one level above the repo has a place there. A
// folder that this machine lacks, a folder further up and an absolute link
// get no copy, and npm drops a link that it cannot resolve.
export async function copyLinkedManifests(
  root: string,
  folder: string,
  projects: readonly string[],
): Promise<void> {
  const targets = new Set<string>();
  for (const project of projects)
    for (const { target } of Lockfile.parse(
      await readFile(join(folder, project, 'package-lock.json'), 'utf8'),
    ).outsideLinks(project))
      targets.add(posix.join(project, target));
  for (const target of targets) {
    if (!target.startsWith('../') || target.startsWith('../../')) continue;
    const manifest = join(target, 'package.json');
    const destination = resolve(folder, manifest);
    await mkdir(dirname(destination), { recursive: true });
    try {
      await copyFile(resolve(root, manifest), destination);
    } catch (error) {
      if (!isErrno(error, 'ENOENT')) throw error;
    }
  }
}
