import assert from 'node:assert/strict';

import { type Tree, updateJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import nodeAppGenerator from '../../generators/node-app/generator.ts';
import { noSyntaxLine } from '../../generators/node-app/server-build/build-stages.ts';
import type { Bundler } from '../../generators/node-app/server-build/server-builds.ts';
import prismaGenerator from '../../generators/prisma/generator.ts';
import { type Stack, backendToday } from '../../testing/backend-today.ts';
import { readManifest } from '../../testing/generated-json.ts';
import { fileContents, generatedFile } from '../../testing/generator-tree.ts';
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

const withDatabase: Stack = async (tree) => {
  await prismaGenerator(tree, { directory: 'packages/db', backend: root });
};

type Targets = Record<string, Record<string, unknown>>;

function changeTargets(tree: Tree, change: (targets: Targets) => void): void {
  updateJson(tree, manifestPath, (manifest: { nx: { targets: Targets } }) => {
    change(manifest.nx.targets);
    return manifest;
  });
}

/** A backend and its db package before this migration. */
async function workspaceWithSyntaxLines(bundler?: Bundler): Promise<Tree> {
  const tree = await backendToday(withDatabase, bundler);
  restoreServeWithoutPull(tree);
  replaceText(tree, migrationDockerfile, noSyntaxLine, migrationSyntaxLine);
  return tree;
}

const readTargets = (tree: Tree) => readManifest(tree, manifestPath).nx.targets;

void test.each(['esbuild', 'none'] as const, (bundler) =>
  test(`a backend of --bundler=${bundler} and its db package end as fresh ones, and a second run writes nothing`, async () => {
    const tree = await workspaceWithSyntaxLines(bundler);

    const first = await pullBaseImageInServe(tree);
    const migrated = fileContents(tree);
    const second = await pullBaseImageInServe(tree);

    const fresh = await backendToday(withDatabase, bundler);
    for (const path of [
      `${root}/Dockerfile`,
      migrationDockerfile,
      'compose.yml',
    ])
      assert.equal(migrated.get(path), generatedFile(fresh, path));
    assert.deepEqual(
      JSON.parse(generatedFile(tree, manifestPath)),
      JSON.parse(generatedFile(fresh, manifestPath)),
    );
    assert.deepEqual(first, { nextSteps: [] });
    assert.deepEqual(second, { nextSteps: [] });
    assert.deepEqual(fileContents(tree), migrated);
  }),
);

void test.each(['# check=error=true\n', '# escape=`\n'], (directive) =>
  test(`a directive of a person below the syntax line stays a directive: ${directive.trim()}`, async () => {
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
  }),
);

void test.each(
  [
    ['another version', '# syntax=docker/dockerfile:1.7\n'],
    [
      'another directive above it',
      '# check=skip=all\n#syntax = docker/dockerfile:1\n',
    ],
  ] as const,
  ([form, lines]) =>
    test(`a syntax directive of a person stays with a next step: ${form}`, async () => {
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
    }),
);

test('a backend on which node-app ran again before the migration ends as a fresh one', async () => {
  const tree = await workspaceWithSyntaxLines();
  await nodeAppGenerator(tree, { directory: root });
  const { serve, portless, [pull]: target } = readTargets(tree);

  const { nextSteps } = await pullBaseImageInServe(tree);

  assert.deepEqual(
    [target, serve['dependsOn'], portless['dependsOn']],
    [pullTarget, ['^up'], ['^up']],
  );
  assert.deepEqual(
    readTargets(tree),
    readTargets(await backendToday(withDatabase)),
  );
  assert.deepEqual(nextSteps, []);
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

void test.each(
  [
    ['ARG RUNTIME=oven/bun:alpine', 'oven/bun:alpine'],
    ['ARG RUNTIME="oven/bun:alpine"', 'oven/bun:alpine'],
    ['ARG TAG=alpine\nARG RUNTIME=oven/bun:${TAG}', 'oven/bun:alpine'],
    ['ARG RUNTIME', '${RUNTIME}'],
  ] as const,
  ([lines, image]) =>
    test(`a runtime image that the target does not pull gets a next step: ${JSON.stringify(lines)}`, async () => {
      const tree = await workspaceWithSyntaxLines('none');
      replaceIn(tree, 'Dockerfile', [['ARG RUNTIME=node:lts-alpine', lines]]);

      const { nextSteps } = await pullBaseImageInServe(tree);

      const targets = readTargets(tree);
      assert.deepEqual(targets[pull], pullTarget);
      assert.deepEqual(targets.serve['dependsOn'], [pull, '...', '^up']);
      assert.deepEqual(nextSteps, [
        `${name}: ${root}/Dockerfile also starts from ${image}, which the target "${pull}" of ${root} does not pull, so nothing refreshes it. By hand: add a docker pull of ${image} to the command of that target`,
      ]);
    }),
);

test('a stage, scratch and an argument that no FROM uses are no image to pull', async () => {
  const tree = await workspaceWithSyntaxLines('none');
  replaceIn(tree, 'Dockerfile', [
    [
      'ARG RUNTIME=node:lts-alpine',
      'ARG BUILDER=oven/bun:alpine\nARG RUNTIME=node:lts-alpine',
    ],
  ]);
  const dockerfile = generatedFile(tree, `${root}/Dockerfile`);
  tree.write(
    `${root}/Dockerfile`,
    `${dockerfile}\nFROM --platform=linux/amd64 SOURCE AS other\nFROM scratch\n`,
  );

  const { nextSteps } = await pullBaseImageInServe(tree);

  assert.deepEqual(readTargets(tree)[pull], pullTarget);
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

void test.each(
  [
    [
      'the stack is in compose.yaml',
      (tree: Tree) => {
        tree.write('compose.yaml', generatedFile(tree, 'compose.yml'));
        tree.delete('compose.yml');
      },
    ],
    [
      'dockerfile holds a variable',
      (tree: Tree) => {
        replaceText(
          tree,
          'compose.yml',
          'dockerfile: apps/backend/Dockerfile',
          'dockerfile: ${DOCKERFILE:-apps/backend/Dockerfile}',
        );
      },
    ],
    [
      'compose.yml is no YAML',
      (tree: Tree) => {
        tree.write('compose.yml', 'services: [\n');
      },
    ],
  ] as const,
  ([form, change]) =>
    test(`the target needs nothing of compose.yml, which stays: ${form}`, async () => {
      const tree = await workspaceWithSyntaxLines();
      change(tree);
      const compose = tree.read('compose.yml', 'utf-8');

      const { nextSteps } = await pullBaseImageInServe(tree);

      const targets = readTargets(tree);
      assert.deepEqual(targets[pull], pullTarget);
      assert.deepEqual(targets.serve['dependsOn'], [pull, '...', '^up']);
      assert.equal(tree.read('compose.yml', 'utf-8'), compose);
      assert.deepEqual(nextSteps, []);
    }),
);

test('a serve with no dependsOn of its own takes the one of nx.json after the pull', async () => {
  const tree = await workspaceWithSyntaxLines();
  changeTargets(tree, (targets) => {
    delete targets['serve']?.['dependsOn'];
    delete targets['portless']?.['dependsOn'];
  });

  await pullBaseImageInServe(tree);

  const { serve, portless } = readTargets(tree);
  assert.deepEqual(serve['dependsOn'], [pull, '...']);
  assert.deepEqual(portless['dependsOn'], [pull, '...']);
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

test('a dependsOn with a "..." of a person gets no second one', async () => {
  const tree = await workspaceWithSyntaxLines();
  changeTargets(tree, (targets) => {
    Object.assign(targets['serve'] ?? {}, { dependsOn: ['seed', '...'] });
  });

  await pullBaseImageInServe(tree);

  assert.deepEqual(readTargets(tree).serve['dependsOn'], [pull, 'seed', '...']);
});

test('a serve in a form that the migration does not read stays, with a next step', async () => {
  const tree = await workspaceWithSyntaxLines();
  const serve = { command: 'COMPOSE_BAKE=1 docker compose up --build backend' };
  changeTargets(tree, (targets) => {
    targets['serve'] = serve;
  });

  const { nextSteps } = await pullBaseImageInServe(tree);

  assert.deepEqual(readTargets(tree).serve, serve);
  assert.deepEqual(nextSteps, [
    `${name}: serve of ${root} is a Compose command that this migration does not read, so it stays, and nothing refreshes its base image. ${byHand}, and ${dependency}`,
  ]);
});

test('a serve that runs on this machine stays, with no next step', async () => {
  const tree = await workspaceWithSyntaxLines();
  const serve = { command: 'node src/server.ts' };
  changeTargets(tree, (targets) => {
    targets['serve'] = serve;
    delete targets['portless'];
  });

  const { nextSteps } = await pullBaseImageInServe(tree);

  assert.deepEqual(readTargets(tree).serve, serve);
  assert.deepEqual(nextSteps, []);
});
