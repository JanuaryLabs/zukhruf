import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Tree, updateJson } from '@nx/devkit';

import nodeAppGenerator from '../../generators/node-app/generator.ts';
import sdkItGenerator from '../../generators/sdk-it/generator.ts';
import { readManifest } from '../../testing/generated-json.ts';
import { generatorTree } from '../../testing/generator-tree.ts';
import { restoreDefaultPorts } from '../../testing/restore-default-ports.ts';
import type { ProjectManifest } from '../workspace.ts';
import addSdkBuildEdges from './add-sdk-build-edges.ts';

const backendPath = 'apps/backend/package.json';
const clientPath = 'apps/backend/.sdk-it/package.json';

/** A backend and its client stub, as today's node-app and sdk-it write them. */
async function workspace(): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await sdkItGenerator(tree, { directory: 'apps/backend' });
  restoreDefaultPorts(tree);
  return tree;
}

/** The same backend and stub as @zukhruf/nx 0.8.59 wrote them: no build-deps, no edge to the backend. */
async function oldWorkspace(): Promise<Tree> {
  const tree = await workspace();
  updateJson(tree, backendPath, (manifest: ProjectManifest) => {
    delete manifest.nx?.targets?.['build-deps'];
    return manifest;
  });
  updateJson(
    tree,
    clientPath,
    (manifest: {
      nx: {
        implicitDependencies?: string[];
        targets: { sdk: { dependsOn?: string[]; inputs: unknown[] } };
      };
    }) => {
      delete manifest.nx.implicitDependencies;
      delete manifest.nx.targets.sdk.dependsOn;
      manifest.nx.targets.sdk.inputs = [
        { projects: ['@acme/backend'], input: 'production' },
        '{workspaceRoot}/package-lock.json',
        '{projectRoot}/package.json',
      ];
      return manifest;
    },
  );
  return tree;
}

test('a client sdk edited by hand leaves the backend and the client as they were, and one next step names the edits of both', async () => {
  const tree = await oldWorkspace();
  // Meddit's client waits for the db generator by name.
  updateJson(
    tree,
    clientPath,
    (manifest: { nx: { targets: { sdk: { dependsOn?: unknown[] } } } }) => {
      manifest.nx.targets.sdk.dependsOn = [
        { projects: ['@acme/db'], target: 'generate' },
      ];
      return manifest;
    },
  );
  const backendBefore = readManifest(tree, backendPath);
  const clientBefore = readManifest(tree, clientPath);

  const { nextSteps } = await addSdkBuildEdges(tree);

  assert.deepEqual(readManifest(tree, backendPath), backendBefore);
  assert.deepEqual(readManifest(tree, clientPath), clientBefore);
  assert.equal(nextSteps.length, 1, nextSteps.join('\n'));
  assert.match(nextSteps[0] ?? '', /apps\/backend\/package\.json/);
  assert.match(
    nextSteps[0] ?? '',
    /"build-deps": \{"dependsOn":\["\^build"\]\}/,
  );
  assert.match(nextSteps[0] ?? '', /apps\/backend\/\.sdk-it\/package\.json/);
  assert.match(
    nextSteps[0] ?? '',
    /"implicitDependencies": \["@acme\/backend"\]/,
  );
  assert.match(nextSteps[0] ?? '', /dependsOn with \["\^build-deps"\]/);
  assert.match(
    nextSteps[0] ?? '',
    /"\^production",\{"dependentTasksOutputFiles":"\*\*\/\*\.ts","transitive":true\}/,
  );
});
