import type { ProjectGraph, ProjectGraphProjectNode } from '@nx/devkit';

import { isRecord, stringsAt } from '../unknown-values.ts';
import {
  isImport,
  workspacePackageName,
} from '../workspace/cached-project-graph.ts';

/**
 * What a project's package.json must declare.
 *
 * - `bundled`: an application whose build inlines the workspace packages it
 *   imports. Their manifests are not there when it is deployed, so its own
 *   manifest declares every npm package they pull in, transitively.
 * - `unbundled`: everything else. It declares only what its own code imports;
 *   whoever installs it resolves the rest.
 */
export type ProjectShape = 'bundled' | 'unbundled';

/**
 * The patterns esbuild leaves to node_modules, as Nx hands them over:
 * `esbuildOptions.external` and `external`, less `excludeFromExternal`, and
 * every package (`*`) when `esbuildOptions.packages` is `'external'`, which
 * `excludeFromExternal` does not reach.
 */
function esbuildExternals(options: unknown): string[] {
  if (!isRecord(options)) return [];
  const excluded = new Set(stringsAt(options, 'excludeFromExternal'));
  const esbuildOptions = options['esbuildOptions'];
  const listed = [
    ...stringsAt(esbuildOptions, 'external'),
    ...stringsAt(options, 'external'),
  ].filter((pattern) => !excluded.has(pattern));
  return isRecord(esbuildOptions) && esbuildOptions['packages'] === 'external'
    ? ['*', ...listed]
    : listed;
}

/** esbuild's rule: a pattern has at most one `*`, which stands for any text. */
function matchesExternal(name: string, pattern: string): boolean {
  const star = pattern.indexOf('*');
  if (star === -1) return name === pattern;
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  return (
    name.length >= prefix.length + suffix.length &&
    name.startsWith(prefix) &&
    name.endsWith(suffix)
  );
}

/**
 * How one project's build ships the workspace packages, read from the project
 * as Nx resolves it: project.json, the target defaults in nx.json, and the
 * targets that Nx plugins infer.
 *
 * An application bundles unless its build compiles with tsc (it emits file by
 * file and keeps each import), as `@nx/js:tsc` or the `tsc --build` target
 * that the `@nx/js/typescript` plugin infers, is `nx:noop` (it ships what
 * other projects built), esbuild with `bundle: false` (it transpiles file by
 * file), or esbuild that leaves a workspace package it imports to
 * node_modules (it installs that package, and inlines only the others), as
 * `packages: 'external'` does for every package. esbuild bundles by default.
 */
export class ProjectBuild {
  readonly shape: ProjectShape;
  /** The workspace packages the build copies into its output. The project's manifest never declares them. */
  readonly inlined: readonly string[];

  constructor(graph: ProjectGraph, project: ProjectGraphProjectNode) {
    const build = project.data.targets?.['build'];
    const options: unknown = build?.options;
    const esbuild = build?.executor?.includes('esbuild') === true;
    const typescript =
      build?.executor === '@nx/js:tsc' ||
      (build?.executor === 'nx:run-commands' &&
        build.metadata?.technologies?.includes('typescript') === true);
    if (
      project.data.projectType !== 'application' ||
      typescript ||
      build?.executor === 'nx:noop' ||
      (esbuild && isRecord(options) && options['bundle'] === false)
    ) {
      this.shape = 'unbundled';
      this.inlined = [];
      return;
    }
    const externals = esbuild ? esbuildExternals(options) : [];
    const external = (name: string) =>
      externals.some((pattern) => matchesExternal(name, pattern));
    const installs = graph.dependencies[project.name]
      ?.filter(isImport)
      .some(({ target }) => {
        const dependency = graph.nodes[target];
        const name = dependency && workspacePackageName(dependency);
        return name !== undefined && external(name);
      });
    this.shape = installs ? 'unbundled' : 'bundled';
    this.inlined = Object.values(graph.nodes)
      .flatMap((node) => workspacePackageName(node) ?? [])
      .filter((name) => !external(name));
  }
}
