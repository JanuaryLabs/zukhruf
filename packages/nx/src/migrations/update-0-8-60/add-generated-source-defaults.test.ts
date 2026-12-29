import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type NxJsonConfiguration, type Tree, updateJson } from '@nx/devkit';

import { updateTargetDefault } from '../../generators/init/nx-json.ts';
import nodeAppGenerator from '../../generators/node-app/generator.ts';
import prismaGenerator from '../../generators/prisma/generator.ts';
import reactAppGenerator from '../../generators/react-app/generator.ts';
import { changes, generatorTree } from '../../testing/generator-tree.ts';
import type { ProjectManifest } from '../workspace.ts';
import addGeneratedSourceDefaults from './add-generated-source-defaults.ts';

/** A backend, a web and a db package, as today's generators write them, without the test inputs that test-backends-in-stack adds. */
async function workspace(): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });
  updateJson(tree, 'nx.json', (nxJson: NxJsonConfiguration) => {
    updateTargetDefault(nxJson, 'test', ({ inputs: _, ...entry }) => entry);
    return nxJson;
  });
  return tree;
}

const generatedCode = { dependentTasksOutputFiles: '**/*.ts' };

/** The same workspace as @zukhruf/nx 0.8.57 wrote it: its reader defaults and the web test's ^sdk. */
async function oldWorkspace(): Promise<Tree> {
  const tree = await workspace();
  updateJson(tree, 'nx.json', (nxJson: NxJsonConfiguration) => {
    nxJson.targetDefaults = {
      ...nxJson.targetDefaults,
      build: {
        cache: true,
        dependsOn: ['^sdk', 'generate', '...'],
        syncGenerators: ['@juristr/nx-tailwind-sync:source-directives'],
        inputs: ['...', generatedCode],
      },
      lint: { cache: true },
      typecheck: {
        dependsOn: [
          'lint',
          'format:check',
          '...',
          '^sdk',
          'generate',
          'migrate:check',
        ],
        inputs: ['...', generatedCode],
      },
      dev: {
        continuous: false,
        dependsOn: ['^sdk'],
        syncGenerators: ['@juristr/nx-tailwind-sync:source-directives'],
      },
      test: {
        options: { env: { NODE_ENV: 'production' } },
        dependsOn: ['...', '^sdk'],
      },
      '@nx/esbuild:esbuild': {
        cache: true,
        dependsOn: ['^build'],
        inputs: [
          'production',
          '^production',
          {
            json: '{workspaceRoot}/tsconfig.json',
            fields: ['extends', 'files', 'include'],
          },
          // Added by @nx/esbuild's own migration update-24-1-0-add-dependent-tasks-output-files-input.
          { dependentTasksOutputFiles: '**/*', transitive: true },
        ],
      },
    };
    return nxJson;
  });
  updateJson(tree, 'apps/web/package.json', (manifest: ProjectManifest) => {
    const test = manifest.nx?.targets?.['test'];
    if (test !== undefined) test.dependsOn = ['^sdk'];
    return manifest;
  });
  return tree;
}

test('a second run writes nothing', async () => {
  const tree = await oldWorkspace();
  await addGeneratedSourceDefaults(tree);
  const first = new Map(changes(tree));

  await addGeneratedSourceDefaults(tree);

  assert.deepEqual(new Map(changes(tree)), first);
});
