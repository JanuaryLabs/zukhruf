import assert from 'node:assert/strict';

import { readJson, updateJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import {
  type GeneratedManifest,
  readManifest,
} from '../../testing/generated-json.ts';
import {
  changes,
  fileContents,
  generatedFile,
  generatorTree,
} from '../../testing/generator-tree.ts';
import { captureLogs } from '../../testing/logger.ts';
import { replaceText } from '../../testing/replace-in.ts';
import libraryGenerator from '../library/generator.ts';
import nodeAppGenerator from '../node-app/generator.ts';
import prismaGenerator from '../prisma/generator.ts';
import reactAppGenerator from '../react-app/generator.ts';
import sdkItGenerator from '../sdk-it/generator.ts';
import { appPackageVersions } from '../versions.ts';
import {
  constantUiMountCode,
  legacyUiMount,
  uiComment,
  uiMount,
} from './files.ts';
import pairGenerator from './generator.ts';

test('a second run changes nothing', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });
  const firstRun = changes(tree);

  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });

  assert.deepEqual(changes(tree), firstRun);
});

test('a second run keeps the versions of the web that a person changed and adds the one that is missing', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });
  const path = 'apps/web/package.json';
  updateJson(tree, path, (manifest: GeneratedManifest) => {
    manifest.dependencies['@acme/backend-client'] = '1.2.3';
    manifest.dependencies.zod = '99.0.0';
    Reflect.deleteProperty(manifest.dependencies, 'fast-content-type-parse');
    return manifest;
  });
  const mine = readManifest(tree, path);

  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });

  mine.dependencies['fast-content-type-parse'] =
    appPackageVersions['fast-content-type-parse'];
  assert.deepEqual(readManifest(tree, path), mine);
});

test('an api whose .env.example has no PORT stops the generator', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  const example = 'apps/backend/.env.example';
  tree.write(
    example,
    (tree.read(example, 'utf-8') ?? '').replace(/^PORT=\d+\n/m, ''),
  );

  await assert.rejects(
    pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' }),
    {
      message:
        'apps/backend/.env.example has no line PORT=<number>, so the port of the server is not known. Add the line with the port that the server listens on.',
    },
  );
});

test('an api with no client gets the one of the sdk-it generator', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  const byHand = generatorTree();
  await nodeAppGenerator(byHand, { directory: 'apps/backend' });
  await sdkItGenerator(byHand, { directory: 'apps/backend' });

  const installTask = await pairGenerator(tree, {
    api: 'apps/backend',
    web: 'apps/web',
  });

  assert.equal(typeof installTask, 'function');
  const [paired, alone] = [fileContents(tree), fileContents(byHand)];
  for (const path of [
    'openapi.ts',
    'sdk-it.config.ts',
    'tsconfig.scripts.json',
    '.sdk-it/package.json',
    '.sdk-it/tsconfig.json',
    'src/routes/healthz.route.ts',
  ]) {
    const file = `apps/backend/${path}`;
    assert.ok(alone.has(file), file);
    assert.equal(paired.get(file), alone.get(file));
  }
});

test('an api with a client keeps it, and there is nothing to install', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await sdkItGenerator(tree, { directory: 'apps/backend' });
  tree.delete('apps/backend/sdk-it.config.ts');

  const installTask = await pairGenerator(tree, {
    api: 'apps/backend',
    web: 'apps/web',
  });

  assert.equal(installTask, undefined);
  assert.ok(!tree.exists('apps/backend/sdk-it.config.ts'));
});

test('an api whose app.ts registers no app.notFound that the generator knows stops the generator', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  tree.write(
    'apps/backend/src/app.ts',
    (tree.read('apps/backend/src/app.ts', 'utf-8') ?? '').replace(
      '\napp.notFound((c) =>',
      '\napp.notFound((context) =>',
    ),
  );

  await assert.rejects(
    pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' }),
    {
      message:
        'apps/backend/src/app.ts has no "\\napp.notFound((c) =>", so the generator cannot mount the UI route in it.',
    },
  );
});

/** Pairs an api whose app.ts has `mount` already, and gives its app.ts. */
async function pairOver(mount: string): Promise<string> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  replaceText(
    tree,
    'apps/backend/src/app.ts',
    '\napp.notFound((c) =>',
    `\n${mount}\n\napp.notFound((c) =>`,
  );

  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });

  return generatedFile(tree, 'apps/backend/src/app.ts');
}

test('a mount that pair wrote before UI_ROOT is replaced, not doubled', async () => {
  const app = await pairOver(legacyUiMount);

  assert.ok(app.includes(`\n${uiMount}\n\napp.notFound((c) =>`), app);
  assert.doesNotMatch(app, /pair fixed the path|uiRoot/);
  assert.equal(app.split("import('./routes/ui.route.ts')").length, 2);
});

test('a mount whose constant another line reads too stays, and is not doubled', async () => {
  const mount = `${uiComment}${constantUiMountCode}\nconsole.log(uiRoot);`;

  const app = await pairOver(mount);

  assert.ok(app.includes(mount), app);
  assert.equal(app.split("import('./routes/ui.route.ts')").length, 2);
});

test('the portless target of the web starts its dev server as a service, live on its folder and on the src of each package but the db', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });
  await libraryGenerator(tree, {
    importPath: '@acme/signals',
    visibility: 'private',
    description: 'Signals of a session.',
  });

  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });

  assert.deepEqual(
    readManifest(tree, 'apps/web/package.json').nx.targets.portless,
    {
      command: 'portless compose up --build --watch web',
      syncGenerators: ['@juristr/nx-tailwind-sync:source-directives'],
    },
  );
  assert.match(
    generatedFile(tree, 'compose.yml'),
    new RegExp(
      RegExp.escape(`
  # @zukhruf/nx:pair adds this service when it is missing, and keeps the one that is here.
  # A save in a package arrives only through its line in volumes: without one it is lost, with no message.
  web:
    profiles:
      - web
    build:
      context: .
      dockerfile: apps/backend/Dockerfile
      target: source
    environment:
      NODE_ENV: development
      API_PROXY_TARGET: http://backend:3000
    command: npx nx run @acme/web:dev --host 0.0.0.0 --port 5173 --output-style=stream-without-prefixes
    ports:
      - 127.0.0.1::5173
    volumes:
      - ./apps/web:/workspace/apps/web
      - ./packages/signals/src:/workspace/packages/signals/src
    healthcheck:
      disable: true
    develop:
      watch:
        - action: rebuild
          path: package-lock.json
`),
    ),
  );
});

test('the image of --bundler=none has the stage that the service of the web runs', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend', bundler: 'none' });
  await reactAppGenerator(tree, { directory: 'apps/web' });

  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });

  assert.match(
    generatedFile(tree, 'apps/backend/Dockerfile'),
    /^FROM manifests AS source$/m,
  );
});

test('a service of the web and a portless target that a person changed stay', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });
  const compose = generatedFile(tree, 'compose.yml')
    .replace('127.0.0.1::5173', '127.0.0.1:5173:5173 # mine')
    .replace('services:\n', 'services:\n  cache:\n    image: valkey\n');
  tree.write('compose.yml', compose);
  const path = 'apps/web/package.json';
  const portless = { command: 'portless run npm start' };
  updateJson(tree, path, (manifest: { nx: { targets: object } }) => {
    Object.assign(manifest.nx.targets, { portless });
    return manifest;
  });

  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });

  assert.equal(generatedFile(tree, 'compose.yml'), compose);
  assert.deepEqual(readManifest(tree, path).nx.targets.portless, portless);
});

test('a service of another thing with the name of the web stays, and the person hears why', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  tree.write(
    'compose.yml',
    generatedFile(tree, 'compose.yml').replace(
      'services:\n',
      'services:\n  web:\n    image: nginx\n',
    ),
  );
  const before = generatedFile(tree, 'compose.yml');

  const { warn } = await captureLogs(() =>
    pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' }),
  );

  assert.deepEqual(warn, [
    [
      'apps/web gets no service in compose.yml, and so no portless target: the service web is there and does not mount apps/web. Give one of the two another name.',
    ],
  ]);
  assert.equal(generatedFile(tree, 'compose.yml'), before);
  assert.equal(
    readManifest(tree, 'apps/web/package.json').nx.targets.portless,
    undefined,
  );
  assert.equal(
    readManifest(tree, 'apps/backend/package.json').nx.targets.portless,
    undefined,
  );
});

test('the portless target of the web names the backend too, so the backend loses its own, and node-app run again does not bring it back', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });

  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });
  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const { targets } = readManifest(tree, 'apps/backend/package.json').nx;
  assert.equal(targets.portless, undefined);
  assert.equal(
    targets.serve.command,
    'docker compose up --build --watch backend',
  );
});

test('a portless target of the backend that a person changed stays', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  const path = 'apps/backend/package.json';
  const portless = { command: 'portless compose up backend worker' };
  updateJson(tree, path, (manifest: { nx: { targets: object } }) => {
    Object.assign(manifest.nx.targets, { portless });
    return manifest;
  });

  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });

  assert.deepEqual(readManifest(tree, path).nx.targets.portless, portless);
});

test('a library outside packages/ gets its mount, pair first', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  const steps = [
    async () => {
      await libraryGenerator(tree, {
        importPath: '@acme/signals',
        directory: 'libs/signals',
        visibility: 'private',
        description: 'Signals.',
      });
    },
    async () => {
      await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });
    },
  ];

  for (const step of steps.toReversed()) await step();

  assert.match(
    generatedFile(tree, 'compose.yml'),
    /volumes:\n {6}- \.\/apps\/web:\/workspace\/apps\/web\n {6}- \.\/libs\/signals\/src:\/workspace\/libs\/signals\/src\n {4}healthcheck:/,
  );
});

test('a mount of the web app with the long form is still the one of the web app, for pair and for library', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });
  tree.write(
    'compose.yml',
    generatedFile(tree, 'compose.yml').replace(
      './apps/web:/workspace/apps/web',
      '{ type: bind, source: ./apps/web/, target: /workspace/apps/web }',
    ),
  );

  const { warn } = await captureLogs(async () => {
    await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });
    await libraryGenerator(tree, {
      importPath: '@acme/signals',
      visibility: 'private',
      description: 'Signals.',
    });
  });

  assert.deepEqual(warn, []);
  assert.match(
    generatedFile(tree, 'compose.yml'),
    /- \.\/packages\/signals\/src:\/workspace\/packages\/signals\/src\n/,
  );
});

test('pair gives nx.json the settings of the portless proxy that it lacks, and keeps a key of a person', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  updateJson(tree, 'nx.json', (nxJson: { targetDefaults: object }) => {
    Object.assign(nxJson.targetDefaults, {
      portless: { options: { env: { PORTLESS_PORT: '8443' } } },
    });
    return nxJson;
  });

  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });

  const { targetDefaults } = readJson<{
    targetDefaults: { portless: unknown };
  }>(tree, 'nx.json');
  assert.deepEqual(targetDefaults.portless, {
    options: {
      env: {
        PORTLESS_PORT: '8443',
        PORTLESS_UNPRIVILEGED: '1',
        PORTLESS_HTTPS: '1',
      },
    },
  });
});
