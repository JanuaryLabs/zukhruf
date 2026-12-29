import { type NxJsonConfiguration, type Tree, updateJson } from '@nx/devkit';

import { unique, updateTargetDefault } from '../../../init/nx-json.ts';
import { appPackageVersions as versions } from '../../../versions.ts';
import {
  buildDepsTarget,
  jsonOnlyEnv,
  writeTargets,
} from '../../project/package-json.ts';
import { preloads } from '../../start-command.ts';
import type { ServerBuild } from '../contract.ts';
import { dockerfile } from './dockerfile.ts';

const executor = '@nx/esbuild:esbuild';

const createRequireBanner =
  "import { createRequire as nodeCreateRequire } from 'node:module'; const require = nodeCreateRequire(import.meta.url);";

const tsSolutionTsconfigInput = {
  json: '{workspaceRoot}/tsconfig.json',
  fields: ['extends', 'files', 'include'],
};

/**
 * An ESM bundle in place of the CommonJS build of @nx/node. The server and
 * each module that Node loads before it are an entry of their own, and
 * `splitting` gives them one copy of what they share, such as logging.ts.
 * With `thirdParty` unset, @nx/esbuild leaves each npm package external, also
 * one that a bundled workspace library imports, and inlines the workspace
 * libraries. `declaration: false` stops the executor from taking `declaration`
 * from the `composite` of the base tsconfig. The development configuration
 * skips the type check; typecheck and the production build keep it. The banner
 * gives the ESM bundle a `require` for an external CommonJS package.
 */
export function buildTarget(projectRoot: string) {
  return {
    executor,
    outputs: ['{options.outputPath}'],
    defaultConfiguration: 'production',
    options: {
      platform: 'node',
      target: 'esnext',
      bundle: true,
      format: ['esm'],
      main: `${projectRoot}/src/server.ts`,
      additionalEntryPoints: preloads.map(
        (module) => `${projectRoot}/src/${module}.ts`,
      ),
      tsConfig: `${projectRoot}/tsconfig.app.json`,
      outputPath: `${projectRoot}/dist`,
      assets: [],
      declaration: false,
      sourcemap: true,
      esbuildOptions: {
        banner: { js: createRequireBanner },
        splitting: true,
      },
    },
    configurations: {
      development: { skipTypeCheck: true },
      production: {},
    },
  };
}

/**
 * An executor-keyed default wins over a name-keyed one (Nx takes the first key
 * that matches and never merges two), so the esbuild entry keeps the Tailwind
 * sync generator of the `build` default away from a backend build.
 */
function configure(tree: Tree, projectRoot: string): void {
  writeTargets(tree, projectRoot, {
    build: buildTarget(projectRoot),
    'build-deps': buildDepsTarget,
  });
  updateJson(tree, 'nx.json', (nxJson: NxJsonConfiguration) => {
    updateTargetDefault(nxJson, executor, (entry) => ({
      ...entry,
      cache: true,
      dependsOn: unique([...(entry.dependsOn ?? []), '^build']),
      inputs: unique([
        ...(entry.inputs ?? []),
        'production',
        '^production',
        tsSolutionTsconfigInput,
      ]),
    }));
    return nxJson;
  });
}

/** The image runs the bundle that esbuild makes of the server and the workspace packages it imports. */
export const esbuild: ServerBuild = {
  executor,
  nxBundler: 'esbuild',
  root: {
    devDependencies: { esbuild: versions.esbuild },
    // esbuild's postinstall puts the native binary in place of its JS wrapper.
    allowScripts: { esbuild: true },
  },
  configure,
  // The bundle inlines the package and leaves its npm packages external, so
  // the image and dependency-checks need them in the app (ADR 0011).
  dependenciesOn: (library) => library.dependencies,
  dockerfile,
  // The image has no source.
  watchStage: {
    name: 'watch',
    folder: '/workspace',
    environment: {
      NODE_ENV: 'production',
      NODE_NO_WARNINGS: jsonOnlyEnv.NODE_NO_WARNINGS,
      OTEL_LOG_LEVEL: `\${OTEL_LOG_LEVEL:-${jsonOnlyEnv.OTEL_LOG_LEVEL}}`,
    },
  },
};
