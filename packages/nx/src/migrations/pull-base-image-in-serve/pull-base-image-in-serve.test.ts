import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Tree, updateJson } from '@nx/devkit';

import { noSyntaxLine } from '../../generators/node-app/server-build/build-stages.ts';
import { backendToday, withDatabase } from '../../testing/backend-today.ts';
import { readManifest } from '../../testing/generated-json.ts';
import { generatedFile } from '../../testing/generator-tree.ts';
import { replaceIn, replaceText } from '../../testing/replace-in.ts';
import { restoreServeWithoutPull } from '../../testing/restore-serve-without-pull.ts';
import pullBaseImageInServe, {
  appSyntaxLine,
  migrationSyntaxLine,
} from './pull-base-image-in-serve.ts';

const name = 'pull-base-image-in-serve';
const root = 'apps/backend';
const manifestPath = `${root}/package.json`;
const migrationDockerfile = 'packages/db/Dockerfile.migration';
const pull = 'pull-base-image';
const pullTarget = {
  command:
    'docker pull node:lts-alpine || echo "The registry did not give node:lts-alpine, so serve builds on the one that this machine has."',
};
const byHand = `By hand: give ${root} the target ${JSON.stringify({ [pull]: pullTarget })}`;
const dependency = `put "${pull}" in the dependsOn of serve`;

type Targets = Record<string, Record<string, unknown>>;

function changeTargets(tree: Tree, change: (targets: Targets) => void): void {
  updateJson(tree, manifestPath, (manifest: { nx: { targets: Targets } }) => {
    change(manifest.nx.targets);
    return manifest;
  });
}

/** A backend and its db package before this migration. */
async function workspaceWithSyntaxLines(): Promise<Tree> {
  const tree = await backendToday(withDatabase);
  restoreServeWithoutPull(tree);
  replaceText(tree, migrationDockerfile, noSyntaxLine, migrationSyntaxLine);
  return tree;
}

const readTargets = (tree: Tree) => readManifest(tree, manifestPath).nx.targets;

test('a directive of a person below the syntax line stays a directive: # check=error=true', async () => {
  const directive = '# check=error=true\n';
  const tree = await workspaceWithSyntaxLines();
  replaceIn(tree, 'Dockerfile', [
    [appSyntaxLine, `${appSyntaxLine}${directive}`],
  ]);
  const dockerfile = generatedFile(tree, `${root}/Dockerfile`);

  const { nextSteps } = await pullBaseImageInServe(tree);

  // Docker reads no directive below a comment, so it must be the first line.
  assert.ok(dockerfile.startsWith(`${appSyntaxLine}${directive}`));
  assert.equal(
    generatedFile(tree, `${root}/Dockerfile`),
    dockerfile.slice(appSyntaxLine.length),
  );
  assert.deepEqual(nextSteps, []);
});

test('a syntax directive of a person stays with a next step: another version', async () => {
  const lines = '# syntax=docker/dockerfile:1.7\n';
  const tree = await workspaceWithSyntaxLines();
  replaceIn(tree, 'Dockerfile', [[appSyntaxLine, lines]]);
  replaceText(tree, migrationDockerfile, migrationSyntaxLine, lines);

  const { nextSteps } = await pullBaseImageInServe(tree);

  assert.ok(generatedFile(tree, `${root}/Dockerfile`).startsWith(lines));
  assert.ok(generatedFile(tree, migrationDockerfile).startsWith(lines));
  assert.deepEqual(
    nextSteps,
    [migrationDockerfile, `${root}/Dockerfile`].map(
      (path) =>
        `${name}: ${path} has a syntax directive that the generators did not write, so it stays, and each build asks the registry for that frontend first, also a cached build. Remove the line when the Dockerfile builds without it`,
    ),
  );
});

test('a backend that has another target of that name stays', async () => {
  const tree = await workspaceWithSyntaxLines();
  changeTargets(tree, (targets) => {
    targets[pull] = { command: 'docker pull registry.acme.dev/node:lts' };
  });
  const manifest = generatedFile(tree, manifestPath);

  const { nextSteps } = await pullBaseImageInServe(tree);

  assert.equal(generatedFile(tree, manifestPath), manifest);
  assert.deepEqual(nextSteps, []);
});

test('a Dockerfile with a base image of a person gets a next step in place of the target', async () => {
  const tree = await workspaceWithSyntaxLines();
  replaceIn(tree, 'Dockerfile', [
    ['FROM node:lts-alpine AS base', 'FROM node:lts-alpine3.23 AS base'],
  ]);
  const manifest = generatedFile(tree, manifestPath);

  const { nextSteps } = await pullBaseImageInServe(tree);

  assert.equal(generatedFile(tree, manifestPath), manifest);
  assert.deepEqual(nextSteps, [
    `${name}: ${root}/Dockerfile does not start from node:lts-alpine, so serve of ${root} stays, and nothing refreshes its base image. ${byHand} with node:lts-alpine3.23 in place of node:lts-alpine, and ${dependency}`,
  ]);
});

test('a serve keeps its other services, its env and its dependsOn', async () => {
  const tree = await workspaceWithSyntaxLines();
  const serve = {
    command: 'docker compose up --build --watch backend mail',
    dependsOn: ['^up', 'seed'],
  };
  changeTargets(tree, (targets) => {
    targets['serve'] = { ...serve, options: { env: { MODE: 'full' } } };
  });

  const { nextSteps } = await pullBaseImageInServe(tree);

  assert.deepEqual(readTargets(tree).serve, {
    ...serve,
    dependsOn: [pull, '^up', 'seed'],
    options: { env: { MODE: 'full' } },
  });
  assert.deepEqual(nextSteps, []);
});
