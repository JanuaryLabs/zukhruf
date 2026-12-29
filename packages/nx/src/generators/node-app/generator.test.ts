import assert from 'node:assert/strict';

import { type Tree, updateJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import {
  type GeneratedManifest,
  readManifest,
} from '../../testing/generated-json.ts';
import {
  fileContents,
  generatedFile,
  generatorTree,
} from '../../testing/generator-tree.ts';
import { captureLogs } from '../../testing/logger.ts';
import authGenerator from '../auth/generator.ts';
import pairGenerator from '../pair/generator.ts';
import prismaGenerator from '../prisma/generator.ts';
import reactAppGenerator from '../react-app/generator.ts';
import sdkItGenerator from '../sdk-it/generator.ts';
import nodeAppGenerator from './generator.ts';

test('a VS Code launch configuration that is there stays', async () => {
  const tree = generatorTree();
  const launchJson = '{ "configurations": [] }\n';
  tree.write('.vscode/launch.json', launchJson);

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.equal(tree.read('.vscode/launch.json', 'utf-8'), launchJson);
});

test('a root package that was there keeps its version', async () => {
  const tree = generatorTree();
  tree.write(
    'package.json',
    JSON.stringify({
      name: '@acme/source',
      devDependencies: { esbuild: '0.27.0' },
      allowScripts: { esbuild: false },
    }),
  );

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const { devDependencies, allowScripts } = readManifest(tree, 'package.json');
  assert.equal(devDependencies.esbuild, '0.27.0');
  assert.equal(allowScripts.esbuild, false);
});

/** A backend with its paired web app. */
async function pairedTree(): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });
  return tree;
}

test('node-app run again on a backend with a web app, a database and sign-in changes no file', async () => {
  const tree = await pairedTree();
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });
  await authGenerator(tree, {
    backend: 'apps/backend',
    db: 'packages/db',
    web: 'apps/web',
  });
  const before = fileContents(tree);

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.deepEqual(fileContents(tree), before);
});

test('node-app run again keeps each file that a person changed or added', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  for (const path of ['src/app.ts', 'src/main.ts', 'eslint.config.mjs']) {
    const file = `apps/backend/${path}`;
    tree.write(file, `${tree.read(file, 'utf-8') ?? ''}// Mine.\n`);
  }
  // nx sync adds a reference for each library that the backend imports.
  updateJson(
    tree,
    'apps/backend/tsconfig.app.json',
    (tsconfig: Record<string, unknown>) => ({
      ...tsconfig,
      references: [{ path: '../../packages/counts/tsconfig.lib.json' }],
    }),
  );
  const before = fileContents(tree);

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.deepEqual(fileContents(tree), before);
});

test('node-app run again keeps the client of a backend, and each file of it that a person changed', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await sdkItGenerator(tree, { directory: 'apps/backend' });
  for (const path of ['openapi.ts', 'sdk-it.config.ts']) {
    const file = `apps/backend/${path}`;
    tree.write(file, `${generatedFile(tree, file)}// Mine.\n`);
  }
  const before = fileContents(tree);

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.deepEqual(fileContents(tree), before);
  assert.match(
    generatedFile(tree, 'apps/backend/Dockerfile'),
    / apps\/backend\/\.sdk-it\/package\.json \.\/$/m,
  );
});

test('node-app run again writes a file that a person deleted', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const before = fileContents(tree);
  tree.write('apps/backend/src/app.ts', '// Mine.\n');
  tree.delete('apps/backend/src/routes/healthz.route.ts');

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.deepEqual(
    fileContents(tree),
    before.set('apps/backend/src/app.ts', '// Mine.\n'),
  );
});

test('node-app run again keeps the values of package.json and adds the target that is missing', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const path = 'apps/backend/package.json';
  const { portless } = readManifest(tree, path).nx.targets;
  updateJson(tree, path, (manifest: GeneratedManifest) => {
    manifest.name = '@acme/api';
    manifest.dependencies.hono = '5.0.0';
    manifest.nx.targets.build.options.external = ['sharp'];
    manifest.nx.targets.seed = { command: 'node seed.ts' };
    Reflect.deleteProperty(manifest.nx.targets, 'portless');
    return manifest;
  });
  const mine = readManifest(tree, path);

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  mine.nx.targets.portless = portless;
  assert.deepEqual(readManifest(tree, path), mine);
  assert.match(
    generatedFile(tree, 'apps/backend/Dockerfile'),
    /--projects @acme\/api$/m,
  );
});

test('node-app run again keeps the values of .env.example and adds the line that is missing', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const path = 'apps/backend/.env.example';
  const mine = `${generatedFile(tree, path)
    .replace('LOG_PRETTY=true', 'LOG_PRETTY=false')
    .replace('HOST=127.0.0.1\n', '')}API_KEY=\n`;
  tree.write(path, mine);

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.equal(generatedFile(tree, path), `${mine}HOST=127.0.0.1\n`);
});

test('the Dockerfile is the generator’s: node-app run again writes it again, with the web app', async () => {
  const tree = await pairedTree();
  const before = generatedFile(tree, 'apps/backend/Dockerfile');
  tree.write('apps/backend/Dockerfile', before.replace('USER node\n', ''));

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.equal(generatedFile(tree, 'apps/backend/Dockerfile'), before);
});

test('with two web apps, the image keeps the one that pair ran on last', async () => {
  const tree = await pairedTree();
  await reactAppGenerator(tree, { directory: 'apps/admin' });
  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/admin' });
  const before = fileContents(tree);

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.match(
    generatedFile(tree, 'apps/backend/Dockerfile'),
    /--projects @acme\/backend,@acme\/admin$/m,
  );
  assert.deepEqual(fileContents(tree), before);
});

test('a paired web app that has another name now stops node-app, which names both ways out', async () => {
  const tree = await pairedTree();
  updateJson(tree, 'apps/web/package.json', (manifest: GeneratedManifest) => ({
    ...manifest,
    name: '@acme/site',
  }));

  await assert.rejects(nodeAppGenerator(tree, { directory: 'apps/backend' }), {
    message:
      'apps/backend/Dockerfile builds @acme/web, which is no project of the workspace, so the generator does not know which web app the image serves. Run @zukhruf/nx:pair with the web app first, or take @acme/web out of --projects in that file.',
  });
});

test('a build with an executor of no server build stops node-app run again', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  updateJson(
    tree,
    'apps/backend/package.json',
    (manifest: GeneratedManifest) => {
      manifest.nx.targets.build.executor = '@nx/webpack:webpack';
      return manifest;
    },
  );

  await assert.rejects(
    nodeAppGenerator(tree, { directory: 'apps/backend' }),
    /The build target of apps\/backend has the executor @nx\/webpack:webpack/,
  );
});

test('node-app run again with another --port keeps the port of the app, and says where to change it', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend', port: 4100 });
  const before = fileContents(tree);

  const { warn } = await captureLogs(() =>
    nodeAppGenerator(tree, { directory: 'apps/backend', port: 8080 }),
  );

  assert.deepEqual(fileContents(tree), before);
  assert.deepEqual(warn, [
    [
      'apps/backend keeps its port 4100, because a second run changes no value that is there. For 8080, change BACKEND_PORT in the root .env.example and .env, and each URL with http://localhost:4100 or http://127.0.0.1:4100, such as BETTER_AUTH_URL in its .env.example and .env and the proxy in the vite.config.ts of its web app.',
    ],
  ]);
});

test('node-app run again writes the Dockerfile with the port that .env.example has now', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const example = generatedFile(tree, 'apps/backend/.env.example');
  tree.write(
    'apps/backend/.env.example',
    example.replace('PORT=3000', 'PORT=8080'),
  );

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const dockerfile = generatedFile(tree, 'apps/backend/Dockerfile');
  assert.match(dockerfile, /^EXPOSE 8080$/m);
  assert.match(dockerfile, / PORT=8080 /);
});

/** The process that the image of the backend starts. */
const command = (tree: Tree) =>
  /^CMD (.+)$/m.exec(generatedFile(tree, 'apps/backend/Dockerfile'))?.[1];

test('an app whose image runs its source keeps it when pair, prisma and auth write into it and node-app runs again', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend', bundler: 'none' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  const { build } = readManifest(tree, 'apps/backend/package.json').nx.targets;

  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });
  await authGenerator(tree, {
    backend: 'apps/backend',
    db: 'packages/db',
    web: 'apps/web',
  });
  const written = fileContents(tree);
  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.equal(
    command(tree),
    '["node", "--import", "./apps/backend/src/env.ts", "--import", "./apps/backend/src/instrumentation.ts", "apps/backend/src/server.ts"]',
  );
  assert.equal(build.executor, 'nx:noop');
  assert.deepEqual(
    readManifest(tree, 'apps/backend/package.json').nx.targets.build,
    build,
  );
  assert.deepEqual(fileContents(tree), written);
});

void test.each(
  [
    ['esbuild', 'none'],
    ['none', 'esbuild'],
  ] as const,
  ([from, to]) =>
    test(`--bundler=${to} on an app of ${from} gives it the build target and the Dockerfile of a new app, and keeps the rest of the app`, async () => {
      const app = async (bundler: 'esbuild' | 'none') => {
        const tree = generatorTree();
        await nodeAppGenerator(tree, {
          directory: 'apps/backend',
          port: 4100,
          bundler,
        });
        await reactAppGenerator(tree, { directory: 'apps/web' });
        await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });
        tree.write('apps/backend/src/app.ts', '// Mine.\n');
        updateJson(
          tree,
          'apps/backend/package.json',
          (manifest: GeneratedManifest) => {
            manifest.dependencies.hono = '5.0.0';
            manifest.nx.targets.seed = { command: 'node seed.ts' };
            return manifest;
          },
        );
        return tree;
      };
      const backendOf = (tree: Tree) =>
        new Map<string, unknown>([
          ...[...fileContents(tree)].filter(([path]) =>
            path.startsWith('apps/backend/'),
          ),
          // Parsed, as the order of its keys has no meaning.
          [
            'apps/backend/package.json',
            readManifest(tree, 'apps/backend/package.json'),
          ],
        ]);
      const tree = await app(from);
      const wanted = backendOf(await app(to));
      assert.notDeepEqual(backendOf(tree), wanted);

      const { info } = await captureLogs(() =>
        nodeAppGenerator(tree, { directory: 'apps/backend', bundler: to }),
      );

      assert.deepEqual(backendOf(tree), wanted);
      assert.match(String(info[0]?.[0]), /nx run @acme\/backend:lint/);
    }),
);

test('node-app with the --bundler that the app has keeps the build target that a person changed', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  updateJson(
    tree,
    'apps/backend/package.json',
    (manifest: GeneratedManifest) => {
      manifest.nx.targets.build.options.external = ['sharp'];
      return manifest;
    },
  );
  const before = fileContents(tree);

  await nodeAppGenerator(tree, {
    directory: 'apps/backend',
    bundler: 'esbuild',
  });

  assert.deepEqual(fileContents(tree), before);
});

test('--bundler replaces a build with an executor of no server build', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const before = fileContents(tree);
  updateJson(
    tree,
    'apps/backend/package.json',
    (manifest: GeneratedManifest) => {
      manifest.nx.targets.build.executor = '@nx/webpack:webpack';
      manifest.nx.targets.build.options.webpackConfig = 'webpack.config.js';
      return manifest;
    },
  );

  await nodeAppGenerator(tree, {
    directory: 'apps/backend',
    bundler: 'esbuild',
  });

  assert.deepEqual(fileContents(tree), before);
});
