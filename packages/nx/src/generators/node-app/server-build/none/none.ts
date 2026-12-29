import { writeTargets } from '../../project/package-json.ts';
import type { ServerBuild } from '../contract.ts';
import { dockerfile } from './dockerfile.ts';

const executor = 'nx:noop';

const buildTarget = {
  // The image installs without devDependencies, and @zukhruf/eslint refuses a
  // package that only they list in no app without a build target.
  executor,
  // The Dockerfile builds the workspace packages through it.
  dependsOn: ['^build'],
  inputs: ['production', '^production'],
  // The Tailwind sync that react-app puts on the `build` default is for a web build.
  syncGenerators: [],
};

/** The image runs the TypeScript source of the server, and the built workspace packages beside it. */
export const none: ServerBuild = {
  executor,
  // @nx/node has no `none`. tsc adds no root package and no target default.
  nxBundler: 'tsc',
  root: {},
  configure: (tree, projectRoot) => {
    writeTargets(tree, projectRoot, { build: buildTarget });
  },
  dependenciesOn: (library) => ({ [library.name]: '*' }),
  dockerfile,
  watchStage: { name: 'runtime', folder: '/app' },
};
