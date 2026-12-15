import { globSync } from 'node:fs';
import { join } from 'node:path';

import { isRecord, stringsAt } from '../unknown-values.ts';
import { readJson } from './project-manifest.ts';

/**
 * The fields of a package.json that Nx's project graph draws an edge from:
 * `readDeps` of nx 24.1 `plugins/js/project-graph/build-dependencies/
 * explicit-package-json-dependencies.js`.
 */
const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
];

/** Each package of a workspace by its npm name, with the packages its manifest declares. */
type WorkspacePackages = ReadonlyMap<string, readonly string[]>;

// Rules run once per linted file; the files of a run share one root.
const packagesByRoot = new Map<string, WorkspacePackages>();

function declared(manifest: Record<string, unknown>): string[] {
  return DEPENDENCY_FIELDS.flatMap((field) => {
    const packages = manifest[field];
    return isRecord(packages) ? Object.keys(packages) : [];
  });
}

function readPackages(root: string): WorkspacePackages {
  const manifest = readJson(join(root, 'package.json'));
  const members = stringsAt(manifest, 'workspaces').flatMap((glob) =>
    globSync(`${glob}/package.json`, { cwd: root }),
  );
  return new Map(
    members.flatMap((path) => {
      const member = readJson(join(root, path));
      const name = isRecord(member) ? member['name'] : undefined;
      return isRecord(member) && typeof name === 'string'
        ? [[name, declared(member)] as const]
        : [];
    }),
  );
}

/**
 * The packages of the workspace at `root`, each package that a `workspaces`
 * glob of the root package.json matches, read from the manifests rather than
 * from Nx's cached project graph, which does not exist on a fresh clone.
 */
function workspacePackages(root: string): WorkspacePackages {
  const known = packagesByRoot.get(root);
  if (known !== undefined) return known;
  const packages = readPackages(root);
  packagesByRoot.set(root, packages);
  return packages;
}

/** The npm names of the packages of the workspace at `root`. */
export function workspacePackageNames(root: string): ReadonlySet<string> {
  return new Set(workspacePackages(root).keys());
}

/**
 * The packages of the workspace at `root` that the package `name` depends on
 * through its manifest, and those they depend on, transitively: the projects
 * that Nx's graph reaches from it through the manifests' edges.
 */
export function workspaceDependencies(
  root: string,
  name: string,
): ReadonlySet<string> {
  const packages = workspacePackages(root);
  const reached = new Set<string>();
  const pending = [...(packages.get(name) ?? [])];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const declaredByNext = packages.get(next);
    if (declaredByNext === undefined || reached.has(next)) continue;
    reached.add(next);
    pending.push(...declaredByNext);
  }
  return reached;
}
