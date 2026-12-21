import {
  type Tree,
  formatFiles,
  getProjects,
  joinPathFragments,
} from '@nx/devkit';

import { rootToolVersions } from '../../generators/versions.ts';
import { raiseDeclaredPins } from '../workspace.ts';

const name = 'move-typescript-native-to-7-1';

const typescriptNative = '@typescript/native';

/**
 * #9477: init writes TypeScript 7.1 as the compiler, `@typescript/native`
 * `npm:typescript@7.1.2`, and the @sdk-it packages of node-app peer on its
 * ~7.1.2. A packageJsonUpdates entry cannot move the alias: nx 24.1.1 migrate
 * stores the alias's plain version, writes `7.1.2`, and npm then cannot fetch
 * `@typescript/native@7.1.2` (ADR 0017 decision 9). So in the root
 * package.json and in each project's package.json that declares
 * `@typescript/native`, a version below the one init writes moves to it, in
 * its section and never down; a manifest that does not declare it is not
 * given it. The `typescript` alias, the TypeScript 6 API that typescript-eslint
 * and Nx load, stays: `@typescript/typescript6` 6.0.2 is its newest.
 */
export default async function moveTypescriptNativeTo71(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const paths = new Set(
    [...getProjects(tree).values()]
      .map(({ root }) => joinPathFragments(root, 'package.json'))
      .filter((path) => tree.exists(path)),
  ).add('package.json');
  const moves = [...paths].flatMap((path) =>
    raiseDeclaredPins(tree, path, {
      [typescriptNative]: rootToolVersions[typescriptNative],
    }),
  );
  await formatFiles(tree);
  // nx migrate reinstalls after a migration only when the root package.json
  // changed (nx 24.0.6 execute-migration.js installDepsIfChanged).
  return {
    nextSteps:
      moves.length > 0
        ? [
            ...moves.map((move) => `${name}: ${move}`),
            `${name}: run npm install, then fix what TypeScript 7.1 reports (its release notes: https://devblogs.microsoft.com/typescript/announcing-typescript-7-1/); an exported destructuring, such as export const { format: count } = …, is a binding pattern in the .d.ts since 7.1 and API Extractor fails on it`,
          ]
        : [],
  };
}
