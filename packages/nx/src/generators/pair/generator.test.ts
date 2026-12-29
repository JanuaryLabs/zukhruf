import assert from 'node:assert/strict';

import { readJson, updateJson, writeJson } from '@nx/devkit';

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
import { lintManifests } from '../../testing/lint-manifests.ts';
import { lintNodeEnv } from '../../testing/lint-node-env.ts';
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

test('the web gets the client of the api, and the api serves the web build', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });

  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });

  const web = readManifest(tree, 'apps/web/package.json');
  assert.equal(web.dependencies['@acme/backend-client'], '*');
  assert.equal(web.dependencies.zod, appPackageVersions.zod);
  assert.equal(
    web.dependencies['fast-content-type-parse'],
    appPackageVersions['fast-content-type-parse'],
  );
  assert.equal(web.nx.implicitDependencies, undefined);
  const api = tree.read('apps/web/src/api.ts', 'utf-8') ?? '';
  assert.match(
    api,
    /^import \{ createBackend \} from '@acme\/backend-client';$/m,
  );
  assert.match(api, /^export const api = createBackend\(\{$/m);
  assert.match(api, /new URL\('\/api', globalThis\.location\.origin\)/);
  const uiRoute =
    tree.read('apps/backend/src/routes/ui.route.ts', 'utf-8') ?? '';
  assert.match(uiRoute, /serveStatic\(\{\n\s+root,\n\s+precompressed: true,/);
  const dockerfile = tree.read('apps/backend/Dockerfile', 'utf-8') ?? '';
  assert.match(dockerfile, /--projects @acme\/backend,@acme\/web$/m);
  assert.match(
    dockerfile,
    /^COPY --parents apps\/\*\/package\.json packages\/\*\/package\.json tools\/\*\/package\.json apps\/backend\/\.sdk-it\/package\.json \.\/\n\nFROM manifests AS dependencies\n/m,
  );
});

test('the SPA route comment is whole and names no other repo', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });

  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });

  const uiRoute =
    tree.read('apps/backend/src/routes/ui.route.ts', 'utf-8') ?? '';
  assert.doesNotMatch(uiRoute, /text2sql|[Ff]actory/);
  assert.doesNotMatch(uiRoute, / and\n\/\/ *\n|routes and\nexport/);
  assert.match(
    uiRoute,
    /A GET under \/api\/ goes on to the API routes and their notFound\.\n/,
  );
});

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

test('an api that is not a node-app stops the generator', async () => {
  const tree = generatorTree();
  await reactAppGenerator(tree, { directory: 'apps/web' });
  writeJson(tree, 'apps/backend/package.json', { name: '@acme/backend' });
  tree.write('apps/backend/src/server.ts', "import './startup.ts';\n");

  await assert.rejects(
    pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' }),
    /apps\/backend has no src\/server\.ts with the line "\/\/ @nx-target-name: serve", so it is not a node-app\. Run @zukhruf\/nx:node-app apps\/backend first\./,
  );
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

test('an api whose build has an executor of no server build stops the generator, which names both and the way out', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  updateJson(
    tree,
    'apps/backend/package.json',
    (manifest: GeneratedManifest) => {
      manifest.nx.targets.build.executor = '@nx/webpack:webpack';
      return manifest;
    },
  );

  await assert.rejects(
    pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' }),
    {
      message:
        "The build target of apps/backend has the executor @nx/webpack:webpack, so the generator does not know how its image gets the server's code. Run @zukhruf/nx:node-app apps/backend --bundler=esbuild|none to replace that target and the Dockerfile.",
    },
  );
});

test('an api with no build target stops the generator', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  updateJson(
    tree,
    'apps/backend/package.json',
    (manifest: GeneratedManifest) => {
      Reflect.deleteProperty(manifest.nx.targets, 'build');
      return manifest;
    },
  );

  await assert.rejects(
    pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' }),
    {
      message:
        "The build target of apps/backend has no executor, so the generator does not know how its image gets the server's code. Run @zukhruf/nx:node-app apps/backend --bundler=esbuild|none to replace that target and the Dockerfile.",
    },
  );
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

test('an api with no app.ts stops the generator', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  tree.delete('apps/backend/src/app.ts');

  await assert.rejects(
    pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' }),
    { message: 'apps/backend/src/app.ts does not exist.' },
  );
});

test('an api whose env.ts has no schema that the generator knows stops the generator, which names UI_ROOT', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  tree.write(
    'apps/backend/src/env.ts',
    (tree.read('apps/backend/src/env.ts', 'utf-8') ?? '').replace(
      'const env = z.object({\n',
      'const env = z.strictObject({\n',
    ),
  );

  await assert.rejects(
    pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' }),
    {
      message:
        'apps/backend/src/env.ts has no "const env = z.object({\\n", so the generator cannot declare UI_ROOT in it.',
    },
  );
});

test('the port of the api goes into the image', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const example = 'apps/backend/.env.example';
  tree.write(
    example,
    generatedFile(tree, example).replace(/^PORT=3000$/m, 'PORT=8080'),
  );
  await reactAppGenerator(tree, { directory: 'apps/web' });

  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });

  const dockerfile = tree.read('apps/backend/Dockerfile', 'utf-8') ?? '';
  assert.match(dockerfile, /^EXPOSE 8080$/m);
});

test('what pair writes lints clean under @zukhruf/eslint', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });

  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });

  assert.deepEqual(await lintManifests(tree), []);
});

test('app.ts mounts the UI route only when UI_ROOT is set, and env.ts declares it optional', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });

  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });

  const app = tree.read('apps/backend/src/app.ts', 'utf-8') ?? '';
  assert.match(
    app,
    /^if \(process\.env\.UI_ROOT !== undefined\) \{\n {2}await \(\n {4}await import\('\.\/routes\/ui\.route\.ts'\)\n {2}\)\.default\(app, process\.env\.UI_ROOT\);\n\}\n\napp\.notFound/m,
  );
  assert.equal(app.split("import('./routes/ui.route.ts')").length, 2);
  assert.match(
    tree.read('apps/backend/src/env.ts', 'utf-8') ?? '',
    /^ {2}UI_ROOT: z\.string\(\)\.min\(1\)\.optional\(\),$/m,
  );
});

test('the UI route reads index.html of UI_ROOT at startup, and the process exits naming the path when it is missing', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });

  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });

  const uiRoute =
    tree.read('apps/backend/src/routes/ui.route.ts', 'utf-8') ?? '';
  assert.match(
    uiRoute,
    /export default async function \(router: Hono, root: string\): Promise<void> \{\n\s+const indexHtml = join\(root, 'index\.html'\);\n\s+const html = await readIndexHtml\(indexHtml\);/,
  );
  assert.match(uiRoute, /return c\.html\(html\);/);
  assert.match(
    uiRoute,
    /error\.code === 'ENOENT'\)\)\s+\{\n\s+throw error;\n\s+\}\n\s+log\.error\(\{\n\s+event: 'ui\.build\.missing',\n\s+message: `UI_ROOT names no web build: \$\{path\} does not exist\. Build the web app, or unset UI_ROOT\.`,\n\s+error,\n\s+\}\);\n\s+await flushLogs\(\);\n\s+process\.exit\(1\);/,
  );
  assert.doesNotMatch(uiRoute, /process\.env/);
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

void test.each(
  [
    ['before UI_ROOT', legacyUiMount],
    ['with a constant for UI_ROOT', `${uiComment}${constantUiMountCode}`],
  ] as const,
  ([label, mount]) =>
    test(`a mount that pair wrote ${label} is replaced, not doubled`, async () => {
      const app = await pairOver(mount);

      assert.ok(app.includes(`\n${uiMount}\n\napp.notFound((c) =>`), app);
      assert.doesNotMatch(app, /pair fixed the path|uiRoot/);
      assert.equal(app.split("import('./routes/ui.route.ts')").length, 2);
    }),
);

test('a mount whose constant another line reads too stays, and is not doubled', async () => {
  const mount = `${uiComment}${constantUiMountCode}\nconsole.log(uiRoot);`;

  const app = await pairOver(mount);

  assert.ok(app.includes(mount), app);
  assert.equal(app.split("import('./routes/ui.route.ts')").length, 2);
});

test('the code that pair writes reads no NODE_ENV', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });

  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });

  assert.deepEqual(await lintNodeEnv(tree), []);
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

void test.each(['esbuild', 'none'] as const, (bundler) =>
  test(`the image of --bundler=${bundler} has the stage that the service of the web runs`, async () => {
    const tree = generatorTree();
    await nodeAppGenerator(tree, { directory: 'apps/backend', bundler });
    await reactAppGenerator(tree, { directory: 'apps/web' });

    await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });

    assert.match(
      generatedFile(tree, 'apps/backend/Dockerfile'),
      /^FROM manifests AS source$/m,
    );
  }),
);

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

test('the portless target of the backend goes too when a person changed serve after node-app wrote it', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  const path = 'apps/backend/package.json';
  updateJson(tree, path, (manifest: { nx: { targets: object } }) => {
    Object.assign(manifest.nx.targets, {
      serve: { command: 'docker compose up --build --watch backend mail' },
    });
    return manifest;
  });

  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });

  assert.equal(readManifest(tree, path).nx.targets.portless, undefined);
});

test('the portless target that node-app built from a serve of a person goes too', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  const path = 'apps/backend/package.json';
  updateJson(tree, path, (manifest: { nx: { targets: object } }) => {
    Reflect.deleteProperty(manifest.nx.targets, 'portless');
    Object.assign(manifest.nx.targets, {
      serve: { command: 'docker compose up --build backend mail' },
    });
    return manifest;
  });
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  assert.deepEqual(readManifest(tree, path).nx.targets.portless, {
    command: 'portless compose up --build backend mail',
  });

  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });

  assert.equal(readManifest(tree, path).nx.targets.portless, undefined);
});

void test.each(['library first', 'pair first'] as const, (order) =>
  test(`a library outside packages/ gets its mount, ${order}`, async () => {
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

    for (const step of order === 'pair first' ? steps.toReversed() : steps)
      await step();

    assert.match(
      generatedFile(tree, 'compose.yml'),
      /volumes:\n {6}- \.\/apps\/web:\/workspace\/apps\/web\n {6}- \.\/libs\/signals\/src:\/workspace\/libs\/signals\/src\n {4}healthcheck:/,
    );
  }),
);

void test.each(
  [
    { form: 'options', mount: './apps/web:/workspace/apps/web:cached' },
    {
      form: 'the long form',
      mount: '{ type: bind, source: ./apps/web/, target: /workspace/apps/web }',
    },
  ],
  ({ form, mount }) =>
    test(`a mount of the web app with ${form} is still the one of the web app, for pair and for library`, async () => {
      const tree = generatorTree();
      await nodeAppGenerator(tree, { directory: 'apps/backend' });
      await reactAppGenerator(tree, { directory: 'apps/web' });
      await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });
      tree.write(
        'compose.yml',
        generatedFile(tree, 'compose.yml').replace(
          './apps/web:/workspace/apps/web',
          mount,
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
    }),
);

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
