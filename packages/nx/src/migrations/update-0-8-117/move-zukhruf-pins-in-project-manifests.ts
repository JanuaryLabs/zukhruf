import { readFileSync } from 'node:fs';

import {
  type Tree,
  formatFiles,
  getProjects,
  joinPathFragments,
  parseJson,
  readJson,
} from '@nx/devkit';
import { satisfies, validRange } from 'semver';

import { parsePin } from '../pin.ts';
import { updateJsonIfChanged } from '../workspace.ts';

interface Manifest {
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
  peerDependencies?: Record<string, string>;
}

const name = 'move-zukhruf-pins-in-project-manifests';

/** The @zukhruf packages that `nx migrate @zukhruf/nx` moves with it: `packageGroup` of this package. */
function packageGroup(): ReadonlySet<string> {
  const manifest = parseJson<{ 'nx-migrations': { packageGroup: string[] } }>(
    readFileSync(new URL('../../../package.json', import.meta.url), 'utf-8'),
  );
  return new Set(manifest['nx-migrations'].packageGroup);
}

/**
 * #5688: `nx migrate @zukhruf/nx@<version>` moves `packageGroup` in the root
 * package.json only (nx 24.0.6 migrate.js updatePackageJson, lines 1461-1497,
 * which reads and writes `<root>/package.json` alone), so each project's
 * package.json kept its @zukhruf pins and npm installed a second copy (Meddit
 * at 0.8.116: @zukhruf/testing 0.8.116 at the root and 0.8.96 in
 * packages/evidence-retrieval). Each package of `packageGroup` that a project
 * pins in dependencies or devDependencies moves to the version nx migrate
 * wrote for @zukhruf/nx in the root, in the style of its pin. A peer range is
 * the contract of a published package, so it stays, and is a next step when it
 * excludes that version.
 */
export default async function moveZukhrufPinsInProjectManifests(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const root = readJson<Manifest>(tree, 'package.json');
  const rootPin =
    root.devDependencies?.['@zukhruf/nx'] ?? root.dependencies?.['@zukhruf/nx'];
  const version =
    typeof rootPin === 'string' ? parsePin(rootPin)?.version : undefined;
  if (version === undefined) {
    return {
      nextSteps: [
        `${name}: package.json pins @zukhruf/nx at ${String(rootPin)}, not at one version, so no project pin moves (#5688)`,
      ],
    };
  }
  const nextSteps: string[] = [];
  const group = packageGroup();
  for (const [, project] of getProjects(tree)) {
    const path = joinPathFragments(project.root, 'package.json');
    if (!tree.exists(path)) continue;
    updateJsonIfChanged(
      tree,
      path,
      readJson<Manifest>(tree, path),
      (manifest) => {
        for (const pins of [manifest.dependencies, manifest.devDependencies]) {
          if (pins === undefined) continue;
          for (const [pkg, pin] of Object.entries(pins)) {
            if (!group.has(pkg) || typeof pin !== 'string') continue;
            const parsed = parsePin(pin);
            // file:, workspace: and other specs that are no pin stay.
            if (parsed === undefined) continue;
            const moved = `${parsed.operator}${version}`;
            if (pin === moved) continue;
            pins[pkg] = moved;
            nextSteps.push(
              `${name}: ${path} ${pkg} ${pin} -> ${moved} (#5688)`,
            );
          }
        }
        for (const [pkg, range] of Object.entries(
          manifest.peerDependencies ?? {},
        ))
          if (
            group.has(pkg) &&
            validRange(range) !== null &&
            !satisfies(version, range)
          )
            nextSteps.push(
              `${name}: ${path} peerDependencies ${pkg} ${range} excludes ${version}: widen it by hand (#5688)`,
            );
      },
    );
  }
  await formatFiles(tree);
  return { nextSteps };
}
