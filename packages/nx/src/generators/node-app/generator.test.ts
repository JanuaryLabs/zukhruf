import assert from 'node:assert/strict';
import { join } from 'node:path';

import { type Tree, readJsonFile, updateJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import {
  type GeneratedManifest,
  readKeys,
  readManifest,
  readNxJson,
} from '../../testing/generated-json.ts';
import {
  changes,
  fileContents,
  generatedFile,
  generatorTree,
  rootPackageNames,
} from '../../testing/generator-tree.ts';
import { lintManifests } from '../../testing/lint-manifests.ts';
import { lintNodeEnv } from '../../testing/lint-node-env.ts';
import { captureLogs } from '../../testing/logger.ts';
import authGenerator from '../auth/generator.ts';
import pairGenerator from '../pair/generator.ts';
import prismaGenerator from '../prisma/generator.ts';
import reactAppGenerator from '../react-app/generator.ts';
import sdkItGenerator from '../sdk-it/generator.ts';
import { appPackageVersions, nxVersion } from '../versions.ts';
import nodeAppGenerator from './generator.ts';

test('a VS Code launch configuration that is there stays', async () => {
  const tree = generatorTree();
  const launchJson = '{ "configurations": [] }\n';
  tree.write('.vscode/launch.json', launchJson);

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.equal(tree.read('.vscode/launch.json', 'utf-8'), launchJson);
});

test('a root package name with no scope stops the generator', async () => {
  const tree = generatorTree('acme');

  await assert.rejects(
    nodeAppGenerator(tree, { directory: 'apps/backend' }),
    /"acme" has no scope/,
  );
});

test('the root gets the build tools at their versions, one Nx version and no swc', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const { devDependencies, allowScripts } = readManifest(tree, 'package.json');
  assert.equal(devDependencies.esbuild, appPackageVersions.esbuild);
  assert.equal(allowScripts.esbuild, true);
  assert.equal(allowScripts['protobufjs'], false);
  // @zukhruf/docker, which the tests use, brings both.
  assert.equal(allowScripts['ssh2'], false);
  assert.equal(allowScripts['cpu-features'], false);
  const names = rootPackageNames(tree);
  assert.deepEqual(
    names.filter(
      (name) =>
        (name === 'nx' || name.startsWith('@nx/')) &&
        devDependencies[name] !== nxVersion,
    ),
    [],
  );
  assert.deepEqual(
    names.filter((name) => name.startsWith('@swc/')),
    [],
  );
  assert.equal(devDependencies['@nx/node'], nxVersion);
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

test('a repo with only a backend installs no React, Vite, Vitest or Tailwind', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.deepEqual(
    rootPackageNames(tree).filter((name) =>
      /react|vite|tailwind|testing-library|happy-dom|@juristr/.test(name),
    ),
    [],
  );
  const nxJson = readNxJson(tree);
  assert.doesNotMatch(JSON.stringify(nxJson), /tailwind|@nx\/react|vitest/);
  assert.deepEqual(readKeys(tree, '.prettierrc').plugins, [
    '@trivago/prettier-plugin-sort-imports',
  ]);
});

test('a .dockerignore that is there stays', async () => {
  const tree = generatorTree();
  tree.write('.dockerignore', 'custom\n');

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.equal(tree.read('.dockerignore', 'utf-8'), 'custom\n');
});

test('what node-app writes lints clean under @zukhruf/eslint', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.deepEqual(await lintManifests(tree), []);
});

test('the code that node-app writes reads no NODE_ENV', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.deepEqual(await lintNodeEnv(tree), []);
});

/** A backend with its paired web app. */
async function pairedTree(): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });
  return tree;
}

test('node-app run again on a paired backend changes no file', async () => {
  const tree = await pairedTree();
  const before = fileContents(tree);

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.deepEqual(fileContents(tree), before);
});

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

test('a backend has no trace of a client: only the ESLint ignores of the root name one', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const traces = [...changes(tree)].flatMap(([path, content = '']) =>
    path.includes('sdk-it') || path.endsWith('openapi.ts')
      ? [path]
      : content
          .split('\n')
          .filter((line) => line.includes('sdk-it'))
          .map((line) => `${path}: ${line.trim()}`),
  );
  assert.deepEqual(traces, ["eslint.config.mjs: '**/.sdk-it',"]);
  assert.ok(!tree.exists('apps/backend/tsconfig.scripts.json'));
  assert.equal(
    readManifest(tree, 'package.json').devDependencies.hono,
    undefined,
  );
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

test('node-app run again gives a backend with no client none', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const before = fileContents(tree);

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.deepEqual(fileContents(tree), before);
  assert.ok(!tree.exists('apps/backend/.sdk-it/package.json'));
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

test('a web app that uses the client with no pair stays out of the image', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  updateJson(tree, 'apps/web/package.json', (manifest: GeneratedManifest) => {
    manifest.dependencies['@acme/backend-client'] = '*';
    return manifest;
  });
  const before = fileContents(tree);

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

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

test('node-app run again with no --port keeps the port of the app', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend', port: 8080 });
  const before = fileContents(tree);

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.deepEqual(fileContents(tree), before);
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

test('node-app run again for an app that lost its port draws one, and says which URLs still have the old one', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend', port: 4100 });
  for (const path of ['.env', '.env.example'])
    tree.write(
      path,
      generatedFile(tree, path).replace('BACKEND_PORT=4100\n', ''),
    );

  const { warn } = await captureLogs(() =>
    nodeAppGenerator(tree, { directory: 'apps/backend' }),
  );

  const [, port = ''] =
    /^BACKEND_PORT=(\d+)$/m.exec(generatedFile(tree, '.env.example')) ?? [];
  assert.deepEqual(warn, [
    [
      `apps/backend gets the new port ${port}, because BACKEND_PORT in the root .env.example and .env has none. Write it into each URL of the app on localhost, such as BETTER_AUTH_URL in its .env.example and .env and the proxy in the vite.config.ts of its web app.`,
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

// nx g gives a generator each default of its schema, so a default port would
// reach a second run as if the person had asked for it.
test('the schema gives no port of its own', () => {
  const schema = readJsonFile<{ properties: { port: { default?: number } } }>(
    join(import.meta.dirname, 'schema.json'),
  );

  assert.equal(schema.properties.port.default, undefined);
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

test('--bundler=esbuild gives the files that no option gives', async () => {
  const tree = generatorTree();
  const other = generatorTree();
  for (const each of [tree, other])
    each.write(
      '.env.example',
      'TELEMETRY_MCP_PORT=29000\nTELEMETRY_UI_PORT=29001\n',
    );

  await nodeAppGenerator(tree, { directory: 'apps/backend', port: 4100 });
  await nodeAppGenerator(other, {
    directory: 'apps/backend',
    port: 4100,
    bundler: 'esbuild',
  });

  assert.deepEqual(fileContents(other), fileContents(tree));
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
