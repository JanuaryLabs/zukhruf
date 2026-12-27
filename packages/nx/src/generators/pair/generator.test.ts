import assert from 'node:assert/strict';
import { test } from 'node:test';

import { updateJson, writeJson } from '@nx/devkit';

import {
  type GeneratedManifest,
  readManifest,
} from '../../testing/generated-json.ts';
import {
  changes,
  generatedFile,
  generatorTree,
} from '../../testing/generator-tree.ts';
import { lintManifests } from '../../testing/lint-manifests.ts';
import { lintNodeEnv } from '../../testing/lint-node-env.ts';
import nodeAppGenerator from '../node-app/generator.ts';
import reactAppGenerator from '../react-app/generator.ts';
import { appPackageVersions } from '../versions.ts';
import { legacyUiMount } from './files.ts';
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

test('an api that dropped its generated client stops the generator, which names the client', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  tree.delete('apps/backend/sdk-it.config.ts');
  tree.delete('apps/backend/.sdk-it');

  await assert.rejects(
    pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' }),
    {
      message:
        'apps/backend has no .sdk-it/package.json, the generated client that pair gives to the web app. Run @zukhruf/nx:node-app apps/backend first, which writes it.',
    },
  );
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
    /^const uiRoot = process\.env\.UI_ROOT;\nif \(uiRoot !== undefined\) \{\n {2}await \(await import\('\.\/routes\/ui\.route\.ts'\)\)\.default\(app, uiRoot\);\n\}\n\napp\.notFound/m,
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

test('a mount that pair wrote before UI_ROOT is replaced, not doubled', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  tree.write(
    'apps/backend/src/app.ts',
    (tree.read('apps/backend/src/app.ts', 'utf-8') ?? '').replace(
      '\napp.notFound((c) =>',
      `\n${legacyUiMount}\n\napp.notFound((c) =>`,
    ),
  );

  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });

  const app = tree.read('apps/backend/src/app.ts', 'utf-8') ?? '';
  assert.doesNotMatch(app, /pair fixed the path/);
  assert.equal(app.split("import('./routes/ui.route.ts')").length, 2);
  assert.match(app, /\.default\(app, uiRoot\);/);
});

test('the code that pair writes reads no NODE_ENV', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });

  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });

  assert.deepEqual(await lintNodeEnv(tree), []);
});
