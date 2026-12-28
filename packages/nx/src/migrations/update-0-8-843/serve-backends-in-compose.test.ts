import assert from 'node:assert/strict';

import { type Tree, updateJson } from '@nx/devkit';
import { parse } from 'yaml';

import { test } from '@zukhruf/parameterized-test';

import { asRecord } from '../../generators/compose.ts';
import prismaGenerator from '../../generators/prisma/generator.ts';
import { backendAlone, backendToday } from '../../testing/backend-today.ts';
import { readManifest } from '../../testing/generated-json.ts';
import { fileContents, generatedFile } from '../../testing/generator-tree.ts';
import { removeTelemetry } from '../../testing/remove-telemetry.ts';
import { replaceIn } from '../../testing/replace-in.ts';
import { restoreHostServe } from '../../testing/restore-host-serve.ts';
import { restoreServeWithoutPull } from '../../testing/restore-serve-without-pull.ts';
import serveBackendsInCompose from './serve-backends-in-compose.ts';

const name = 'serve-backends-in-compose';
const root = 'apps/backend';
const manifestPath = `${root}/package.json`;

/** The workspace of `backendToday` as node-app 0.8.843 wrote it. */
async function release(bundler?: 'esbuild' | 'none'): Promise<Tree> {
  const tree = await backendToday(backendAlone, bundler);
  removeTelemetry(tree);
  restoreServeWithoutPull(tree);
  return tree;
}

/** The workspace of `backendToday` as node-app 0.8.841 wrote it. */
async function before(bundler?: 'esbuild' | 'none'): Promise<Tree> {
  const tree = await backendToday(backendAlone, bundler);
  restoreServeWithoutPull(tree);
  restoreHostServe(tree);
  return tree;
}

const changeTargets = (tree: Tree, targets: Record<string, unknown>) => {
  updateJson(tree, manifestPath, (manifest: { nx: { targets: object } }) => {
    Object.assign(manifest.nx.targets, targets);
    return manifest;
  });
};

void test.each(['esbuild', 'none'] as const, (bundler) =>
  test(`a backend of --bundler=${bundler} ends as a fresh one, and a second run writes nothing`, async () => {
    const tree = await before(bundler);
    assert.doesNotMatch(generatedFile(tree, 'compose.yml'), /develop:/);

    const first = await serveBackendsInCompose(tree);
    const migrated = fileContents(tree);
    const second = await serveBackendsInCompose(tree);

    assert.deepEqual(migrated, fileContents(await release(bundler)));
    assert.deepEqual(first, { nextSteps: [] });
    assert.deepEqual(second, { nextSteps: [] });
    assert.deepEqual(fileContents(tree), migrated);
  }),
);

test('the serve of a backend that prisma wired keeps its ^up', async () => {
  const tree = await backendToday(async (wired) => {
    await prismaGenerator(wired, { directory: 'packages/db', backend: root });
  });
  restoreServeWithoutPull(tree);
  restoreHostServe(tree);

  await serveBackendsInCompose(tree);

  assert.deepEqual(readManifest(tree, manifestPath).nx.targets.serve, {
    command: 'docker compose up --build --watch backend',
    dependsOn: ['^up'],
  });
});

test('the root env files and compose.yml keep the values, services and comments of a person', async () => {
  const tree = await before();
  tree.write('.env', 'COMPOSE_PROFILES=database\nBACKEND_PORT=9999\n');
  const database =
    '  # Ours too.\n  database:\n    image: postgres\n    environment: *shared\n';
  tree.write(
    'compose.yml',
    generatedFile(tree, 'compose.yml')
      .replace('    ports:\n', '    # Ours.\n    ports:\n')
      .replace('    build:\n', '    # The image.\n    build:\n')
      .replace('      args:\n', '      # Its commit.\n      args:\n')
      .replace('    environment:\n', '    environment: &shared\n')
      .concat(database),
  );

  const { nextSteps } = await serveBackendsInCompose(tree);

  assert.deepEqual(nextSteps, []);
  assert.equal(
    generatedFile(tree, '.env'),
    'COMPOSE_PROFILES=database,backend\nBACKEND_PORT=9999\nBACKEND_WATCH=true\n',
  );
  assert.equal(
    generatedFile(tree, 'compose.yml'),
    generatedFile(await release(), 'compose.yml')
      .replace('    ports:\n', '    # Ours.\n    ports:\n')
      .replace('    build:\n', '    # The image.\n    build:\n')
      .replace('      args:\n', '      # Its commit.\n      args:\n')
      .replace('    environment:\n', '    environment: &shared\n')
      .concat(database),
  );
});

const services = async () => {
  const text = generatedFile(await release(), 'compose.yml');
  return `, ${JSON.stringify(asRecord(parse(text))?.['services'])}`;
};
const twoTargets = `${name}: ${manifestPath} keeps docker:build and docker:run, because no service backend of compose.yml builds ${root}/Dockerfile. Remove them when one does`;

void test.each(
  [
    {
      change: 'has a serve target of its own',
      make: (tree: Tree) => {
        changeTargets(tree, {
          serve: { options: { env: { NODE_ENV: 'production', FLAG: '1' } } },
        });
      },
      definition: true,
      steps: [],
    },
    {
      change: 'has no serve target',
      make: (tree: Tree) => {
        changeTargets(tree, { serve: undefined });
      },
      definition: true,
      steps: [],
    },
    {
      change: 'has no line PORT=<number> in .env.example',
      make: (tree: Tree) => {
        replaceIn(tree, '.env.example', [['PORT=3000\n', '']]);
      },
      definition: false,
      steps: [],
    },
    {
      change: 'has a build target that node-app did not write',
      make: (tree: Tree) => {
        changeTargets(tree, { build: { executor: '@nx/webpack:webpack' } });
      },
      definition: false,
      steps: [],
    },
    {
      change: `has a Dockerfile with no stage watch, and its stage build is not the one node-app wrote (npx nx g @zukhruf/nx:node-app ${root} writes the file again)`,
      make: (tree: Tree) => {
        replaceIn(tree, 'Dockerfile', [
          ['\nCOPY . .\n', '\nCOPY . .\nARG OURS\n'],
        ]);
      },
      definition: true,
      steps: [],
    },
    {
      change:
        'has no service backend in compose.yml that is the one node-app wrote',
      make: (tree: Tree) => {
        tree.write(
          'compose.yml',
          `${generatedFile(tree, 'compose.yml')}    restart: always\n`,
        );
      },
      definition: true,
      steps: [],
    },
    {
      change:
        'has no service backend in compose.yml that is the one node-app wrote',
      make: (tree: Tree) => {
        tree.write(
          'compose.yml',
          generatedFile(tree, 'compose.yml')
            .replace('    build:\n', '    build: &image\n')
            .concat('  worker:\n    build: *image\n'),
        );
      },
      definition: true,
      steps: [],
    },
    {
      change:
        'has no service backend in compose.yml that is the one node-app wrote',
      make: (tree: Tree) => {
        tree.write('compose.yml', 'services: {\n');
      },
      definition: true,
      steps: [twoTargets],
    },
    {
      change:
        'has no service backend in compose.yml that is the one node-app wrote',
      make: (tree: Tree) => {
        tree.write('compose.yml', 'services:\n  database:\n    image: x\n');
      },
      definition: true,
      steps: [twoTargets],
    },
  ],
  ({ change, make, definition, steps }) =>
    test(`a backend that ${change} keeps its serve on the host, and its docker targets while no service builds its image: ${steps.length}`, async () => {
      const tree = await before();
      make(tree);
      const compose = generatedFile(tree, 'compose.yml');
      const example = generatedFile(tree, `${root}/.env.example`);
      const { targets } = readManifest(tree, manifestPath).nx;

      const { nextSteps } = await serveBackendsInCompose(tree);

      assert.equal(generatedFile(tree, 'compose.yml'), compose);
      assert.equal(generatedFile(tree, `${root}/.env.example`), example);
      const moved = readManifest(tree, manifestPath).nx.targets;
      assert.deepEqual(moved.serve, targets.serve);
      const kept = steps.length > 0;
      assert.deepEqual(
        moved['docker:build'],
        kept ? targets['docker:build'] : undefined,
      );
      assert.equal(
        generatedFile(tree, `${root}/Dockerfile`).includes('docker:build'),
        kept,
      );
      assert.equal(tree.exists('.env'), false);
      assert.deepEqual(nextSteps, [
        `${name}: ${root} ${change}, so its serve stays on the host. By hand: give compose.yml the services of a new node-app${definition ? await services() : ''}, the root .env the switches, and serve the command "docker compose up --build --watch backend"`,
        ...steps,
      ]);
    }),
);

test('a line that a person added before the build stays in the source that both stages get', async () => {
  const added = [['\nCOPY . .\n', '\nCOPY . .\nRUN ./ours.sh\n']] as const;
  const tree = await before();
  replaceIn(tree, 'Dockerfile', added);
  const fresh = await release();
  replaceIn(fresh, 'Dockerfile', added);

  const { nextSteps } = await serveBackendsInCompose(tree);

  assert.deepEqual(nextSteps, []);
  assert.equal(
    generatedFile(tree, `${root}/Dockerfile`),
    generatedFile(fresh, `${root}/Dockerfile`),
  );
});

test('a backend with no target build-deps gets the one that the stage watch runs', async () => {
  const tree = await before();
  changeTargets(tree, { 'build-deps': undefined });

  await serveBackendsInCompose(tree);

  assert.deepEqual(readManifest(tree, manifestPath).nx.targets['build-deps'], {
    dependsOn: ['^build'],
  });
});

test('a docker target that a person changed stays, with a next step, and the other one goes', async () => {
  const tree = await before();
  const own = { command: 'docker build --tag ours .' };
  changeTargets(tree, { 'docker:build': own });

  const { nextSteps } = await serveBackendsInCompose(tree);

  const { targets } = readManifest(tree, manifestPath).nx;
  assert.deepEqual(targets['docker:build'], own);
  assert.equal(targets['docker:run'], undefined);
  assert.match(
    generatedFile(tree, `${root}/Dockerfile`),
    /: `nx run @acme\/backend:docker:build`\.$/m,
  );
  assert.deepEqual(nextSteps, [
    `${name}: the target docker:build of ${manifestPath} is not the one node-app wrote, so it stays. docker compose builds and starts the image: remove the target when nothing else needs it`,
  ]);
});
