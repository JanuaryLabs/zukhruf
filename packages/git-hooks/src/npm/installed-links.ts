import type { Stats } from 'node:fs';
import { lstat, readdir, readlink, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { isErrno } from '@zukhruf/fs';

import { workspaceFolders } from '../snapshot/workspaces.ts';

// An installed package that is a link to a folder outside the repo.
export interface InstalledOutsideLink {
  // Its folder, relative to the repo, such as `node_modules/@x/y`.
  readonly folder: string;
  readonly name: string;
  // The real path of the folder that the link points to.
  readonly target: string;
}

// The packages in `node_modules` of the repo at `repo`, a real path, and in
// `node_modules` of each of its workspaces, that bring in a folder outside the
// repo. A workspace link points inside the repo. A snapshot's node_modules is
// a mirror: each entry links to the entry of the same name in the install it
// mirrors (`linkPackages`), so such a link is judged by that entry.
export async function installedOutsideLinks(
  repo: string,
): Promise<InstalledOutsideLink[]> {
  const links: InstalledOutsideLink[] = [];
  for (const folder of [
    'node_modules',
    ...(await workspaceFolders(repo)).map((workspace) =>
      join(workspace, 'node_modules'),
    ),
  ]) {
    for (const name of await packageNames(join(repo, folder))) {
      const entry = join(repo, folder, name);
      if (!(await lstat(entry)).isSymbolicLink()) continue;
      // The real path also throws on a loop of links, before the walk.
      const target = await linkTarget(entry);
      if (await bringsInOutside(repo, entry, name))
        links.push({ folder: join(folder, name), name, target });
    }
  }
  return links;
}

// Whether the link `entry` of the package `name`, installed in the
// node_modules of `root`, brings in a folder outside `root`. A link to the
// entry of the same name in another node_modules mirrors that install: an
// installed folder there passes, and a link there is judged against its own
// install, so a mirror of an `npm link` is still refused. The link's own
// text names that entry; a real path would skip past it to the last folder.
async function bringsInOutside(
  root: string,
  entry: string,
  name: string,
): Promise<boolean> {
  const target = resolve(dirname(entry), await readlink(entry));
  const mirrored = `${sep}${join('node_modules', name)}`;
  if (target.endsWith(mirrored)) {
    const installed = await installedEntry(target);
    if (installed !== undefined)
      return (
        installed.isSymbolicLink() &&
        (await bringsInOutside(
          await realpath(target.slice(0, -mirrored.length)),
          target,
          name,
        ))
      );
  }
  const inRoot = relative(root, await linkTarget(entry));
  return inRoot.startsWith('..') || isAbsolute(inRoot);
}

// The entry at `path`, unless no entry is there.
async function installedEntry(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return undefined;
    throw error;
  }
}

// The package names of a node_modules folder: `x` and `@scope/x`. Dot
// entries, such as `.bin`, are not packages. A workspace without its own
// node_modules has none.
async function packageNames(folder: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(folder);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return [];
    throw error;
  }
  const names: string[] = [];
  for (const name of entries) {
    if (name.startsWith('.')) continue;
    if (name.startsWith('@') && (await lstat(join(folder, name))).isDirectory())
      for (const scoped of await readdir(join(folder, name)))
        names.push(`${name}/${scoped}`);
    else names.push(name);
  }
  return names;
}

// The real path of the folder that a link points to. A link to a folder that
// does not exist has no real path, so its text names the folder.
async function linkTarget(link: string): Promise<string> {
  try {
    return await realpath(link);
  } catch (error) {
    if (!isErrno(error, 'ENOENT')) throw error;
    return resolve(dirname(link), await readlink(link));
  }
}
