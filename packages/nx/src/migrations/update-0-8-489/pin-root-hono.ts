import {
  type Tree,
  getProjects,
  joinPathFragments,
  readJson,
  updateJson,
} from '@nx/devkit';
import { valid } from 'semver';

import { sortKeys } from '../../generators/init/root-package-json.ts';

interface Manifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

/**
 * #7272: node-app pins hono exactly in the backend, and the root's
 * @sdk-it/openapi brings @sdk-it/hono with hono ^4.7.4, so npm puts the newest
 * hono at the root for evlog, @hono/node-server and @zukhruf/authentication and
 * nests the backend's pin beside it. HonoRequest is keyed by a unique symbol,
 * so the two copies' types never match and the backend's typecheck fails
 * (TS2769). The root gets the projects' exact pin of hono as node-app writes it
 * now, and npm dedupes to one copy. A root that declares hono keeps it, and
 * projects that pin different versions leave the root as it is, with a next step.
 */
export default function pinRootHono(tree: Tree): { nextSteps: string[] } {
  const root = readJson<Manifest>(tree, 'package.json');
  const declared =
    root.dependencies?.['hono'] ?? root.devDependencies?.['hono'];
  if (declared !== undefined && declared !== '') return { nextSteps: [] };
  const pins = new Map<string, string[]>();
  for (const { root: projectRoot } of getProjects(tree).values()) {
    const path = joinPathFragments(projectRoot, 'package.json');
    if (!tree.exists(path)) continue;
    const manifest = readJson<Manifest>(tree, path);
    const version =
      manifest.dependencies?.['hono'] ?? manifest.devDependencies?.['hono'];
    if (version === undefined || valid(version) === null) continue;
    pins.set(version, [...(pins.get(version) ?? []), path]);
  }
  const [first, ...others] = pins;
  if (first === undefined) return { nextSteps: [] };
  const [only, paths] = first;
  if (others.length > 0) {
    const named = [...pins].map(
      ([version, paths]) => `${version} (${paths.join(', ')})`,
    );
    return {
      nextSteps: [
        `pin-root-hono: the projects pin different versions of hono, ${named.join(', ')}; give them one version and add it to the root devDependencies, so npm installs one copy (#7272)`,
      ],
    };
  }
  updateJson(tree, 'package.json', (manifest: Manifest) => ({
    ...manifest,
    devDependencies: sortKeys({ ...manifest.devDependencies, hono: only }),
  }));
  return {
    nextSteps: [
      `pin-root-hono: package.json devDependencies hono ${only}, the pin of ${paths.join(', ')} (#7272)`,
    ],
  };
}
