import type {
  ProjectFileMap,
  ProjectGraph,
  ProjectGraphProjectNode,
} from '@nx/devkit';

import {
  type DependencyPolicyOptions,
  dependencyPolicy,
} from '../nx-policy/dependency-policy.ts';
import { fileMapReader } from '../workspace/nx-file-map.ts';
import { buildOrderOnlyPackages } from './build-order.ts';
import { BuildTimeFiles } from './build-time.ts';
import { BundleReach, checkedFiles } from './bundle-reach.ts';
import { ModuleImports } from './module-imports.ts';
import { ProjectBuild } from './project-build.ts';
import { checkedProjects, testSupportFiles } from './test-support.ts';

/** The project's shape decides `includeTransitiveDependencies`, so a repo does not set it. */
export type ManifestPolicyOptions = Omit<
  DependencyPolicyOptions,
  'includeTransitiveDependencies'
>;

/**
 * The complete `@nx/dependency-checks` options for `project`: the shared
 * policy, the repo's switches, and what its shape demands. When `fileMap`
 * (Nx's cached file map) is given, no project declares what only its
 * build-time files import, transitively, and a bundled project declares the
 * npm packages of the modules its bundle loads, followed import by import
 * from its shipped files through each workspace package's `exports`; without
 * it, of every file of each workspace package it inlines. No project declares
 * the workspace packages its build inlines, what a project it only builds
 * after imports, or what a `testing/` folder that its package does not
 * publish imports.
 */
export function manifestPolicy(
  graph: ProjectGraph,
  project: ProjectGraphProjectNode,
  options: ManifestPolicyOptions = {},
  fileMap: ProjectFileMap = {},
) {
  const build = new ProjectBuild(graph, project, options.buildTargets);
  const bundled = build.shape === 'bundled';
  const shared = dependencyPolicy({
    ...options,
    includeTransitiveDependencies: bundled,
  });
  const policy = {
    ...shared,
    ignoredFiles: [
      ...shared.ignoredFiles,
      ...testSupportFiles(graph, project, bundled, shared.buildTargets),
    ],
    ignoredDependencies: [
      ...build.inlined,
      ...(bundled ? buildOrderOnlyPackages(graph, project) : []),
    ],
  };
  if (Object.keys(fileMap).length === 0) return policy;
  // Nx before 23.2 lacks the file map functions (april runs this rule on Nx 22.7.8): every file counts, as before.
  const nx = fileMapReader();
  if (!nx) return policy;
  const counted = checkedFiles(fileMap, project, policy, nx);
  const imports = new ModuleImports(graph, fileMap, policy.buildTargets);
  const buildTime = {
    ...policy,
    ignoredFiles: [
      ...policy.ignoredFiles,
      ...checkedProjects(graph, project, bundled).flatMap(
        (node) =>
          new BuildTimeFiles(
            node,
            fileMap,
            counted(node),
            policy.buildTargets ?? ['build'],
            imports,
            nx,
          ).globs,
      ),
    ],
  };
  if (!bundled) return buildTime;
  const { unloaded, typeOnly } = new BundleReach(
    graph,
    fileMap,
    project,
    buildTime,
    nx,
    imports,
  );
  return {
    ...buildTime,
    ignoredFiles: [...buildTime.ignoredFiles, ...unloaded],
    ignoredDependencies: [...buildTime.ignoredDependencies, ...typeOnly],
  };
}
