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
import { BundleReach } from './bundle-reach.ts';
import { ProjectBuild } from './project-build.ts';
import { testSupportFiles } from './test-support.ts';

/** The project's shape decides `includeTransitiveDependencies`, so a repo does not set it. */
export type ManifestPolicyOptions = Omit<
  DependencyPolicyOptions,
  'includeTransitiveDependencies'
>;

/**
 * The complete `@nx/dependency-checks` options for `project`: the shared
 * policy, the repo's switches, and what its shape demands. A bundled project declares the npm packages of the modules its
 * bundle loads, followed import by import from its shipped files through each
 * workspace package's `exports`, when `fileMap` (Nx's cached file map) is
 * given; without it, of every file of each workspace package it inlines. No
 * project declares the workspace packages its build inlines, what a project
 * it only builds after imports, or what a `testing/` folder that its manifest
 * does not publish imports.
 */
export function manifestPolicy(
  graph: ProjectGraph,
  project: ProjectGraphProjectNode,
  options: ManifestPolicyOptions = {},
  fileMap: ProjectFileMap = {},
) {
  const build = new ProjectBuild(graph, project);
  const bundled = build.shape === 'bundled';
  const shared = dependencyPolicy({
    ...options,
    includeTransitiveDependencies: bundled,
  });
  const policy = {
    ...shared,
    ignoredFiles: [
      ...shared.ignoredFiles,
      ...testSupportFiles(graph, project, bundled),
    ],
    ignoredDependencies: [
      ...build.inlined,
      ...(bundled ? buildOrderOnlyPackages(graph, project) : []),
    ],
  };
  if (!bundled || Object.keys(fileMap).length === 0) return policy;
  // Nx before 23.2 lacks the file map functions (april runs this rule on Nx 22.7.8): every file of an inlined package counts, as before.
  const nx = fileMapReader();
  if (!nx) return policy;
  const { unloaded } = new BundleReach(graph, fileMap, project, policy, nx);
  return { ...policy, ignoredFiles: [...policy.ignoredFiles, ...unloaded] };
}
