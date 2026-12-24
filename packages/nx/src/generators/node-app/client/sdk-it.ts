import { type Tree, updateJson } from '@nx/devkit';

import { addLines } from '../../add-lines.ts';
import { unique } from '../../init/nx-json.ts';
import type { App } from '../node-app.ts';
import { clientManifest, clientTsconfig } from './package.ts';

/**
 * The OpenAPI definition of the backend, as \`sdk-it init\` (0.53.43) writes
 * it: sdk-it analyzes the Hono routes that the tsconfig reaches.
 */
function openapiTs(name: string): string {
  return `import { defineOpenApi } from '@sdk-it/openapi';

// The solution tsconfig.json lists no files, so the routes are read through
// the app config.
export default defineOpenApi({
  tsconfig: new URL('./tsconfig.app.json', import.meta.url),
  document: {
    openapi: '3.1.0',
    info: { title: '${name}', version: '1.0.0' },
  },
});
`;
}

/**
 * The sdk-it config, as \`sdk-it init\` (0.53.43) writes it. \`name\` is the
 * client's name (\`backend\` exports \`createBackend\`), and the client goes to
 * the default output, ./.sdk-it.
 */
function sdkItConfig(
  projectName: string,
  name: string,
  packageName: string,
): string {
  return `import { defineConfig } from '@sdk-it/cli';

import openapi from './openapi.ts';

// Project mode: the routes of openapi.ts are analyzed in memory and compiled
// into the ./.sdk-it workspace package (\`nx run ${projectName}:sdk\`).
export default defineConfig({
  openapi,
  name: '${name}',
  packageName: '${packageName}',
});
`;
}

/**
 * The backend's \`build-deps\`, which the client's \`sdk\` runs through
 * \`^build-deps\`: the builds of the backend's dependencies, and their
 * generators, run before sdk-it reads the backend's types. Nx makes a target
 * with no command a no-op.
 */
export const buildDepsTarget = { dependsOn: ['^build'] };

export function wireSdk(
  tree: Tree,
  { projectRoot, name, projectName, rootOffset, scope }: App,
): void {
  const packageName = `@${scope}/${name}-client`;
  tree.write(`${projectRoot}/openapi.ts`, openapiTs(name));
  tree.write(
    `${projectRoot}/sdk-it.config.ts`,
    sdkItConfig(projectName, name, packageName),
  );
  const stubPath = `${projectRoot}/.sdk-it/package.json`;
  if (!tree.exists(stubPath)) {
    tree.write(stubPath, clientManifest(packageName, projectName));
  }
  const tsconfigPath = `${projectRoot}/.sdk-it/tsconfig.json`;
  if (!tree.exists(tsconfigPath)) {
    tree.write(tsconfigPath, clientTsconfig(rootOffset));
  }
  // A path, not a glob: npm matches workspace globs without `dot`, so
  // `apps/*/.sdk-it` never links the package.
  updateJson(tree, 'package.json', (packageJson: { workspaces?: string[] }) => {
    packageJson.workspaces = unique([
      ...(packageJson.workspaces ?? []),
      `${projectRoot}/.sdk-it`,
    ]);
    return packageJson;
  });
  addLines(
    tree,
    '.gitignore',
    '**/.sdk-it/*\n!**/.sdk-it/package.json\n!**/.sdk-it/tsconfig.json\n',
  );
  addLines(tree, '.prettierignore', '.sdk-it\n');
}
