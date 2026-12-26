import { join, posix } from 'node:path';

import {
  type ProjectGraph,
  type ProjectGraphProjectNode,
  workspaceRoot,
} from '@nx/devkit';

import type { AskedRange } from '../nx-policy/installed-versions.ts';
import { isRecord } from '../unknown-values.ts';
import type { FileMapReader } from '../workspace/nx-file-map.ts';
import { readJson } from '../workspace/project-manifest.ts';
import type { CheckedFiles } from './bundle-reach.ts';
import type { ModuleImports } from './module-imports.ts';
import { npmPublishes } from './npm-publishes.ts';
import { checkedProjects, isPrivate } from './test-support.ts';

/** The sections whose packages npm installs with the project, as Nx's dependency-checks reads them. */
export const PRODUCTION_SECTIONS = [
  'dependencies',
  'peerDependencies',
  'optionalDependencies',
] as const;

/**
 * What the code of a project needs of a package, from the least to the most:
 *
 * - `types`: its types, in a module that nothing says the project ships. No
 *   section but `devDependencies` is needed for that.
 * - `loaded`: its code, in a module that nothing says the project ships. The
 *   manifest must list the package, in any section.
 * - `shipped`: the project ships the import, so a production section must list
 *   the package.
 */
const NEEDS = ['types', 'loaded', 'shipped'] as const;
export type Need = (typeof NEEDS)[number];

/** A package that the manifest of a project must declare. */
export interface DemandedPackage {
  /** The version in Nx's project graph, or the one to write for a workspace package. */
  readonly version: string;
  readonly need: Need;
  /**
   * What the workspace packages that a bundled app inlines ask for: each one
   * whose modules load the package and whose manifest declares it.
   */
  readonly asked: readonly AskedRange[];
}

/** The entries of `PRODUCTION_SECTIONS` in one record. */
export function productionDependencies(
  manifest: unknown,
): Record<string, unknown> {
  if (!isRecord(manifest)) return {};
  return Object.fromEntries(
    PRODUCTION_SECTIONS.map((section) => manifest[section])
      .filter(isRecord)
      .flatMap((entries) => Object.entries(entries)),
  );
}

/**
 * The modules that `files` import, directly or through each other, and that
 * Nx's file map lacks, such as a client that a generator writes and git
 * ignores. A bundle keeps no type-only import, but the declarations of an
 * unbundled package name what it imports (`withTypes`).
 */
function generatedModules(
  files: readonly string[],
  imports: ModuleImports,
  withTypes: boolean,
): string[] {
  const generated = new Set<string>();
  const follow = (file: string) => {
    const module = imports.read(file);
    if (!module) return;
    const resolutions = withTypes
      ? [...module.loads, ...module.types]
      : module.loads;
    for (const resolution of resolutions) {
      if (resolution.kind !== 'files') continue;
      for (const target of resolution.files) {
        if (!imports.isMapped(target)) generated.add(target);
      }
    }
  };
  files.forEach(follow);
  // A Set gives what is added during the loop too.
  for (const file of generated) follow(file);
  return [...generated];
}

/**
 * What an import in a file of `project` needs of its package. The inputs of a
 * build target say what ships, so with one of `buildTargets` each counted
 * import ships, as in Nx's dependency-checks. Without one, only npm's list of
 * the published files says it, and npm publishes nothing of a private package.
 */
function importNeeds(
  project: ProjectGraphProjectNode,
  manifest: unknown,
  buildTargets: readonly string[],
): (file: string, typeOnly: boolean) => Need {
  if (buildTargets.some((name) => project.data.targets?.[name]))
    return () => 'shipped';
  const { root } = project.data;
  const published = npmPublishes(manifest, join(workspaceRoot, root));
  return (file, typeOnly) => {
    // Who installs the package reads the types of a published file too.
    if (published(posix.relative(root, file))) return 'shipped';
    return typeOnly ? 'types' : 'loaded';
  };
}

/**
 * The packages that `manifest`, the one of `project`, must declare, by name:
 * those that the files which `counted` gives import, of `project` and, when it
 * is `bundled`, of each project that Nx's dependency-checks walks from it. They
 * are npm packages, and workspace packages that have one of `buildTargets`,
 * because Nx's check takes a workspace package without a build for one that
 * nobody can install. A generated module counts as the file that imports it
 * does, though Nx's file map lacks it.
 */
export function demandedPackages(
  graph: ProjectGraph,
  project: ProjectGraphProjectNode,
  manifest: unknown,
  bundled: boolean,
  buildTargets: readonly string[],
  counted: CheckedFiles,
  imports: ModuleImports,
  nx: FileMapReader,
): ReadonlyMap<string, DemandedPackage> {
  const need = importNeeds(project, manifest, buildTargets);
  const projects = checkedProjects(graph, project, bundled).map((node) => ({
    node,
    files: counted(node).map(({ file }) => file),
  }));
  const generated = generatedModules(
    projects.flatMap(({ files }) => files),
    imports,
    !bundled,
  );
  const workspacePackages = new Map<
    string,
    { readonly name: string; readonly version: string } | undefined
  >();
  const readWorkspacePackage = (target: string) => {
    const data = graph.nodes[target]?.data;
    if (!data || !buildTargets.some((name) => data.targets?.[name]))
      return undefined;
    const own = readJson(join(workspaceRoot, data.root, 'package.json'));
    if (!isRecord(own) || typeof own['name'] !== 'string') return undefined;
    // npm links the workspace package for `*`. A private one has no version to
    // follow, and nobody installs a private manifest from the registry.
    const linked = isPrivate(own) || isPrivate(manifest);
    return {
      name: own['name'],
      version:
        !linked && typeof own['version'] === 'string' ? own['version'] : '*',
    };
  };
  /** The name and version of the package at a node of the graph, when a manifest can declare it. */
  const packageAt = (target: string) => {
    const external = graph.externalNodes?.[target];
    if (external) {
      return external.type === 'npm'
        ? { name: external.data.packageName, version: external.data.version }
        : undefined;
    }
    if (!workspacePackages.has(target))
      workspacePackages.set(target, readWorkspacePackage(target));
    return workspacePackages.get(target);
  };
  const demanded = new Map<
    string,
    { readonly version: string; need: Need; readonly asked: AskedRange[] }
  >();
  for (const { node, files } of projects) {
    const path = posix.join(node.data.root, 'package.json');
    const loaded = new Set<string>();
    for (const file of [
      ...files,
      ...generated.filter((name) => imports.read(name)?.project === node.name),
    ]) {
      // A manifest declares packages and imports none.
      if (file === path) continue;
      const types = imports.read(file)?.typeOnly;
      for (const target of imports.targets(file, nx)) {
        const found = packageAt(target);
        if (!found) continue;
        const { name, version } = found;
        const typeOnly = types?.has(name) === true;
        if (!typeOnly) loaded.add(name);
        const wanted = need(file, typeOnly);
        const known = demanded.get(name);
        if (!known) demanded.set(name, { version, need: wanted, asked: [] });
        else if (NEEDS.indexOf(wanted) > NEEDS.indexOf(known.need))
          known.need = wanted;
      }
    }
    if (node === project) continue;
    const file = join(workspaceRoot, path);
    const library = readJson(file);
    const by = isRecord(library) ? library['name'] : undefined;
    const declared = productionDependencies(library);
    for (const name of loaded) {
      const range = declared[name];
      if (typeof by === 'string' && typeof range === 'string')
        demanded.get(name)?.asked.push({ by, range, manifest: file });
    }
  }
  return demanded;
}
