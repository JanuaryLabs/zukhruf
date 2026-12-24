import { basename, dirname } from 'node:path';

import {
  type Tree,
  readJson,
  updateJson,
  visitNotIgnoredFiles,
} from '@nx/devkit';
import {
  buildPackageJsonPatterns,
  buildPackageJsonWorkspacesMatcher,
} from '@nx/devkit/internal';

const name = 'rename-root-package-that-names-a-project';

const LOCKFILE = 'package-lock.json';

interface PackageJson {
  name?: string;
  nx?: { name?: string };
}

interface ProjectJson {
  name?: string;
}

interface PackageLock {
  name?: string;
  packages?: Record<string, { name?: string }>;
}

/**
 * ADR 0035: `@zukhruf/nx/lint` makes the workspace root a project, which Nx
 * names from the root package.json `name`. When another project has that
 * name, Nx stops every command with "multiple projects named" (two
 * package.json names), or drops the other project with no error (a
 * project.json name: elt lost packages/elt on 0.8.585), so the names are read
 * from the files as Nx reads them. The
 * root package gets Nx's own name for a workspace root, `@<name>/source`
 * (`@<scope>/source` for `@<scope>/<name>`), in package.json and in the
 * `name` and `packages[""].name` of package-lock.json. A new name that is
 * taken too is a next step and left.
 */
export default function renameRootPackageThatNamesAProject(tree: Tree): {
  nextSteps: string[];
} {
  if (!tree.exists('package.json')) return { nextSteps: [] };
  const root = rootProjectName(tree);
  if (root === undefined) return { nextSteps: [] };
  const taken = otherProjectNames(tree);
  if (!taken.has(root)) return { nextSteps: [] };

  const renamed = sourceName(root);
  if (renamed === root || taken.has(renamed)) {
    return {
      nextSteps: [
        `${name}: the root package.json is named ${root}, as another project is, and ${renamed} is taken too, so it stays; give the root package.json a name no project has, or Nx stops every command (ADR 0035).`,
      ],
    };
  }

  updateJson<PackageJson>(tree, 'package.json', (json) => ({
    ...json,
    name: renamed,
  }));
  const hasLockfile = tree.exists(LOCKFILE);
  if (hasLockfile) {
    updateJson<PackageLock>(tree, LOCKFILE, (lock) => {
      lock.name = renamed;
      const workspace = lock.packages?.[''];
      if (workspace !== undefined) workspace.name = renamed;
      return lock;
    });
  }
  return {
    nextSteps: [
      `${name}: the root package.json is named ${renamed}, not ${root}, which another project has (ADR 0035)${hasLockfile ? `; so is ${LOCKFILE}` : ''}`,
    ],
  };
}

/**
 * The name Nx gives the root project when it comes from the root package.json
 * `name`. A root project.json `name` or a package.json `nx.name` overrides
 * it, and then renaming the package would not change the project's name.
 */
function rootProjectName(tree: Tree): string | undefined {
  const pkg = readJson<PackageJson>(tree, 'package.json');
  if (pkg.nx?.name !== undefined) return undefined;
  const projectJsonNamesRoot =
    tree.exists('project.json') &&
    readJson<ProjectJson>(tree, 'project.json').name !== undefined;
  return projectJsonNamesRoot ? undefined : pkg.name;
}

/**
 * The name of each project other than the root, by Nx's rules: a folder with
 * a project.json, or with a package.json that the npm workspaces globs match;
 * its project.json `name`, else its package.json `nx.name`, else its
 * package.json `name`, else, for a package.json, its folder's name.
 */
function otherProjectNames(tree: Tree): Set<string> {
  const projectJsonRoots = new Set<string>();
  const packageJsonRoots = new Set<string>();
  visitNotIgnoredFiles(tree, '', (path) => {
    const folder = dirname(path);
    if (folder === '.') return;
    if (basename(path) === 'project.json') projectJsonRoots.add(folder);
    if (basename(path) === 'package.json') packageJsonRoots.add(folder);
  });
  const isInWorkspaces = buildPackageJsonWorkspacesMatcher(
    buildPackageJsonPatterns(tree.root, (file: string) =>
      readJson<PackageJson>(tree, file),
    ),
  );
  const names = new Set<string>();
  for (const folder of projectJsonRoots.union(packageJsonRoots)) {
    const hasProjectJson = projectJsonRoots.has(folder);
    const hasPackageJson =
      packageJsonRoots.has(folder) &&
      (hasProjectJson || isInWorkspaces(`${folder}/package.json`));
    const pkg = hasPackageJson
      ? readJson<PackageJson>(tree, `${folder}/package.json`)
      : undefined;
    const project = hasProjectJson
      ? readJson<ProjectJson>(tree, `${folder}/project.json`)
      : undefined;
    const projectName =
      project?.name ??
      pkg?.nx?.name ??
      pkg?.name ??
      (pkg === undefined ? undefined : basename(folder).toLowerCase());
    if (projectName !== undefined) names.add(projectName);
  }
  return names;
}

/** Nx's name for a workspace root: `@elt/source` for `elt`, `@s/source` for `@s/n`. */
function sourceName(packageName: string): string {
  const scope = packageName.startsWith('@')
    ? packageName.slice(1).replace(/\/.*$/s, '')
    : packageName;
  return `@${scope}/source`;
}
