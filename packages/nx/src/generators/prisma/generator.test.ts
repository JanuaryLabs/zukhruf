import assert from 'node:assert/strict';

import { updateJson, writeJson } from '@nx/devkit';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

import {
  type GeneratedManifest,
  readManifest,
  readNxJson,
  readTsconfig,
} from '../../testing/generated-json.ts';
import {
  changes,
  generatedFile,
  generatorTree,
} from '../../testing/generator-tree.ts';
import { lintManifests } from '../../testing/lint-manifests.ts';
import nodeAppGenerator from '../node-app/generator.ts';
import { appPackageVersions, zukhrufVersion } from '../versions.ts';
import prismaGenerator from './generator.ts';

test('writes a db package whose client is generated into src/prisma and not committed', async () => {
  const tree = generatorTree();

  await prismaGenerator(tree, { directory: 'packages/db' });

  const schema = tree.read('packages/db/schema.prisma', 'utf-8') ?? '';
  assert.match(schema, /provider\s+= "prisma-client"/);
  assert.match(schema, /output\s+= "src\/prisma"/);
  assert.match(schema, /importFileExtension = "ts"/);
  assert.match(schema, /datasource db \{\n\s+provider = "postgresql"\n\}/);
  const config = tree.read('packages/db/prisma.config.ts', 'utf-8') ?? '';
  assert.match(config, /schema: '\.'/);
  assert.match(config, /migrations: \{ path: 'migrations' \}/);
  assert.doesNotMatch(config, /dotenv/);
  assert.match(
    tree.read('packages/db/migrations/migration_lock.toml', 'utf-8') ?? '',
    /^provider = "postgresql"$/m,
  );
  assert.ok(tree.exists('packages/db/models/.gitkeep'));
  assert.match(
    tree.read('packages/db/src/index.ts', 'utf-8') ?? '',
    /new PrismaClient\(\{ adapter: new PrismaPg\(options\) \}\)/,
  );
  assert.match(
    tree.read('.gitignore', 'utf-8') ?? '',
    /^packages\/db\/src\/prisma$/m,
  );
  assert.match(
    tree.read('.prettierignore', 'utf-8') ?? '',
    /^packages\/db\/src\/prisma$/m,
  );
  const eslint = tree.read('packages/db/eslint.config.mjs', 'utf-8') ?? '';
  assert.match(eslint, /ignores: \['src\/prisma\/\*\*'\]/);
  assert.doesNotMatch(eslint, /allowDefaultProject/);
  assert.ok(!tree.exists('packages/db/project.json'));
});

test('prisma.config.ts is type-checked by tsconfig.scripts.json, not by the default project of typed lint', async () => {
  const tree = generatorTree();

  await prismaGenerator(tree, { directory: 'packages/db' });

  assert.ok(tree.exists('packages/db/prisma.config.ts'));
  const scripts = readTsconfig(tree, 'packages/db/tsconfig.scripts.json');
  assert.deepEqual(scripts.include, ['prisma.config.ts']);
  assert.match(scripts.compilerOptions.outDir, /^out-tsc\//);
  assert.match(scripts.compilerOptions.tsBuildInfoFile, /^out-tsc\//);
  assert.deepEqual(readTsconfig(tree, 'packages/db/tsconfig.json').references, [
    { path: './tsconfig.lib.json' },
    { path: './tsconfig.test.json' },
    { path: './tsconfig.scripts.json' },
  ]);
  for (const config of ['eslint.config.mjs', 'packages/db/eslint.config.mjs']) {
    assert.doesNotMatch(
      tree.read(config, 'utf-8') ?? '',
      /allowDefaultProject/,
      config,
    );
  }
});

test('the manifest exports the client and the test helper, and writes no Prisma target', async () => {
  const tree = generatorTree();

  await prismaGenerator(tree, { directory: 'packages/db' });

  const manifest = readManifest(tree, 'packages/db/package.json');
  assert.equal(manifest.name, '@acme/db');
  assert.equal(manifest.type, 'module');
  assert.deepEqual(manifest.exports['.'], {
    development: './src/index.ts',
    types: './dist/index.d.ts',
    import: './dist/index.js',
    default: './dist/index.js',
  });
  assert.deepEqual(manifest.exports['./testing'], {
    development: './src/testing.ts',
    types: './dist/testing.d.ts',
    import: './dist/testing.js',
    default: './dist/testing.js',
  });
  assert.deepEqual(Object.keys(manifest.dependencies), [
    '@prisma/adapter-pg',
    '@prisma/client',
    'pg',
    'tslib',
  ]);
  assert.deepEqual(Object.keys(manifest.devDependencies), [
    '@types/pg',
    '@zukhruf/testing',
    'prisma',
  ]);
  assert.deepEqual(Object.keys(manifest.nx), ['targets']);
  assert.deepEqual(Object.keys(manifest.nx.targets), ['up', 'down']);
});

test('compose.dev.yml runs the image of the deployed stack on 127.0.0.1, at the port option, with a database of the scope', async () => {
  const tree = generatorTree('@meddit/source');

  await prismaGenerator(tree, { directory: 'packages/db', port: 5435 });

  const compose = tree.read('compose.dev.yml', 'utf-8') ?? '';
  assert.match(compose, /^ {4}image: postgres:18-alpine$/m);
  assert.match(compose, /^ {6}- '127\.0\.0\.1:5435:5432'$/m);
  assert.match(compose, /^ {6}POSTGRES_DB: meddit$/m);
  assert.match(compose, /^ {6}- database:\/var\/lib\/postgresql$/m);
  assert.match(compose, /pg_isready/);
  const url = 'postgresql://postgres:postgres@127.0.0.1:5435/meddit';
  for (const path of ['packages/db/.env.example', 'packages/db/.env']) {
    assert.match(
      tree.read(path, 'utf-8') ?? '',
      new RegExp(`^CONNECTION_STRING=${url}$`, 'm'),
    );
  }
});

test('the up target starts the local Postgres, waits for it, and migrates only it', async () => {
  const tree = generatorTree('@meddit/source');

  await prismaGenerator(tree, { directory: 'packages/db', port: 5435 });

  const { up, down } = readManifest(tree, 'packages/db/package.json').nx
    .targets;
  assert.deepEqual(up, {
    executor: 'nx:run-commands',
    options: {
      commands: [
        'docker compose --file ../../compose.dev.yml up --detach --wait database',
        'prisma migrate deploy',
      ],
      parallel: false,
      cwd: '{projectRoot}',
      env: {
        NODE_ENV: 'production',
        CONNECTION_STRING:
          'postgresql://postgres:postgres@127.0.0.1:5435/meddit',
      },
    },
  });
  assert.deepEqual(down, {
    command: 'docker compose --file ../../compose.dev.yml down',
    options: { cwd: '{projectRoot}' },
  });
});

test('a compose.dev.yml that is there stays', async () => {
  const tree = generatorTree();
  const compose = 'services:\n  redis:\n    image: redis:8-alpine\n';
  tree.write('compose.dev.yml', compose);

  await prismaGenerator(tree, { directory: 'packages/db' });

  assert.equal(tree.read('compose.dev.yml', 'utf-8'), compose);
});

test('the Prisma CLI, client and adapter have one exact stable version', async () => {
  const tree = generatorTree();

  await prismaGenerator(tree, { directory: 'packages/db' });

  const { dependencies, devDependencies } = readManifest(
    tree,
    'packages/db/package.json',
  );
  const written = [
    devDependencies.prisma,
    dependencies['@prisma/client'],
    dependencies['@prisma/adapter-pg'],
  ];
  assert.deepEqual(written, [
    appPackageVersions.prisma,
    appPackageVersions.prisma,
    appPackageVersions.prisma,
  ]);
  assert.match(appPackageVersions.prisma, /^\d+\.\d+\.\d+$/);
});

test('src/testing.ts applies the migrations once into a @zukhruf/testing template keyed by the hash of the migration files', async () => {
  const tree = generatorTree();

  await prismaGenerator(tree, { directory: 'packages/db' });

  const testing = tree.read('packages/db/src/testing.ts', 'utf-8') ?? '';
  assert.match(
    testing,
    /^import \{ Postgres \} from '@zukhruf\/testing\/postgres';$/m,
  );
  assert.match(
    testing,
    /resolve\(import\.meta\.dirname, '\.\.', 'migrations'\)/,
  );
  assert.match(
    testing,
    /glob\('\*\/migration\.sql', \{ cwd: migrationsDir \}\)/,
  );
  assert.match(
    testing,
    /export const migrated = new Postgres\(\{ environment: process\.env \}\)\.template\(\{\n\s+key: hash\('sha256', JSON\.stringify\(migrations\)\),\n\s+build: \(database\) => applySchema\(database\.connectionString\),\n\}\);/,
  );
  assert.doesNotMatch(testing, /export[^\n]*applySchema/);
  assert.equal(
    readManifest(tree, 'packages/db/package.json').devDependencies[
      '@zukhruf/testing'
    ],
    zukhrufVersion,
  );
  assert.equal(
    readTsconfig(tree, 'packages/db/tsconfig.lib.json').compilerOptions
      .rewriteRelativeImportExtensions,
    true,
  );
});

void test.each(
  [
    {
      testFile: 'packages/db/src/index.test.ts',
      client: './index.ts',
      testing: './testing.ts',
    },
    {
      testFile: 'apps/backend/src/database.test.ts',
      client: '@acme/db',
      testing: '@acme/db/testing',
    },
  ],
  ({ testFile, client, testing }) =>
    test(`${testFile} takes each database as a clone of the migrated template`, async () => {
      const tree = generatorTree();
      await nodeAppGenerator(tree, { directory: 'apps/backend' });

      await prismaGenerator(tree, {
        directory: 'packages/db',
        backend: 'apps/backend',
      });

      const content = tree.read(testFile, 'utf-8') ?? '';
      assert.ok(
        content.includes(`import { createPrisma } from '${client}';`),
        content,
      );
      assert.ok(
        content.includes(`import { migrated } from '${testing}';`),
        content,
      );
      assert.match(
        content,
        /await using database = await migrated\.database\(\);/,
      );
      assert.doesNotMatch(content, /applySchema|@zukhruf\/testing\/postgres/);
    }),
);

test('the migration image installs the CLI from the lockfile and runs migrate deploy', async () => {
  const tree = generatorTree();

  await prismaGenerator(tree, { directory: 'packages/db' });

  const dockerfile =
    tree.read('packages/db/Dockerfile.migration', 'utf-8') ?? '';
  assert.match(dockerfile, /^# syntax=docker\/dockerfile:1\.7-labs$/m);
  assert.match(dockerfile, /^FROM node:lts-alpine$/m);
  assert.match(dockerfile, /^COPY --parents \*\*\/package\.json \.\/$/m);
  assert.match(dockerfile, /^RUN npm ci --workspace=@acme\/db /m);
  assert.match(dockerfile, /^WORKDIR \/workspace\/packages\/db$/m);
  assert.match(dockerfile, /^COPY packages\/db\/migrations \.\/migrations$/m);
  assert.match(dockerfile, /^CMD \["npx", "prisma", "migrate", "deploy"\]$/m);
  assert.doesNotMatch(dockerfile, /dotenv/);
  assert.ok(tree.exists('.dockerignore'));
});

test('nx.json lists the prisma plugin once, and migrate:check runs before typecheck', async () => {
  const tree = generatorTree();

  await prismaGenerator(tree, { directory: 'packages/db' });
  await prismaGenerator(tree, { directory: 'packages/db' });

  const { plugins, targetDefaults } = readNxJson(tree);
  assert.equal(
    plugins.filter((entry: unknown) => entry === '@zukhruf/nx/prisma').length,
    1,
  );
  assert.deepEqual(targetDefaults.typecheck.dependsOn, [
    'lint',
    'format:check',
    '...',
    'generate',
    '^sdk',
    'migrate:check',
  ]);
});

test('the root gets @zukhruf/testing and the install scripts of Prisma', async () => {
  const tree = generatorTree();

  await prismaGenerator(tree, { directory: 'packages/db' });

  const root = readManifest(tree, 'package.json');
  assert.equal(root.devDependencies['@zukhruf/testing'], zukhrufVersion);
  assert.equal(root.allowScripts['@prisma/engines'], true);
  assert.equal(root.allowScripts.prisma, false);
  assert.equal(root.allowScripts.ssh2, false);
  assert.equal(root.allowScripts['cpu-features'], false);
  assert.ok(!('prisma' in root.devDependencies), 'the package holds the CLI');
});

test('a backend connects to the database before it serves and disconnects on SIGTERM', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });

  assert.match(
    tree.read('apps/backend/src/env.ts', 'utf-8') ?? '',
    /CONNECTION_STRING: z\.string\(\)\.min\(1\),/,
  );
  for (const path of ['apps/backend/.env.example', 'apps/backend/.env']) {
    assert.match(
      tree.read(path, 'utf-8') ?? '',
      /^CONNECTION_STRING=postgresql:\/\/postgres:postgres@127\.0\.0\.1:5432\/acme$/m,
    );
  }
  const startup = tree.read('apps/backend/src/startup.ts', 'utf-8') ?? '';
  assert.match(startup, /^import '\.\/env\.ts';/);
  assert.match(startup, /import \{ createPrisma \} from '@acme\/db';/);
  assert.match(
    startup,
    /connectionString: process\.env\.CONNECTION_STRING,[\s\S]*await prisma\.\$queryRaw`SELECT 1`;/,
  );
  assert.doesNotMatch(startup, /export \{\};/);
  const server = tree.read('apps/backend/src/server.ts', 'utf-8') ?? '';
  assert.match(server, /import \{ prisma \} from '\.\/startup\.ts';/);
  assert.match(
    server,
    /async onSignal\(\) \{[\s\S]*await prisma\.\$disconnect\(\);\n\s+await flushLogs\(\);/,
  );
  const manifest = readManifest(tree, 'apps/backend/package.json');
  assert.ok(!('@acme/db' in manifest.dependencies), 'the bundle inlines it');
  assert.deepEqual(
    {
      '@prisma/adapter-pg': manifest.dependencies['@prisma/adapter-pg'],
      '@prisma/client': manifest.dependencies['@prisma/client'],
      pg: manifest.dependencies.pg,
      tslib: manifest.dependencies.tslib,
    },
    readManifest(tree, 'packages/db/package.json').dependencies,
  );
  assert.equal(manifest.nx.projectType, 'application');
  assert.equal(manifest.nx.tags, undefined);
  assert.match(
    tree.read('apps/backend/src/routes/healthz.route.ts', 'utf-8') ?? '',
    /c\.json\(\{ status: 'ok', sha: process\.env\.BUILD_SHA \?\? null \}\)/,
  );
});

test('the test harness of the backend starts the server on a database of its own, which goes after the server', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });

  const harness =
    tree.read('apps/backend/src/testing/server.ts', 'utf-8') ?? '';
  assert.match(harness, /^import \{ migrated \} from '@acme\/db\/testing';$/m);
  // The stack disposes the last resource first.
  assert.match(
    harness,
    /resources\.use\(await migrated\.database\(\)\);\n\s+const server = resources\.use\(/,
  );
  assert.match(
    harness,
    /^ {8}CONNECTION_STRING: database\.connectionString,$/m,
  );
});

test('a backend with no test harness, as an older node-app wrote it, gets none', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  tree.delete('apps/backend/src/testing/server.ts');

  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });

  assert.ok(!tree.exists('apps/backend/src/testing/server.ts'));
});

test("the backend's serve runs the up target of the db package it imports first", async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });

  assert.deepEqual(
    readManifest(tree, 'apps/backend/package.json').nx.targets.serve,
    {
      dependsOn: ['^build', '^up'],
      options: { env: { NODE_ENV: 'production', NODE_NO_WARNINGS: '1' } },
    },
  );
});

test('a second run with the backend adds nothing twice', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const options = { directory: 'packages/db', backend: 'apps/backend' };
  await prismaGenerator(tree, options);
  const firstRun = changes(tree);

  await prismaGenerator(tree, options);

  assert.deepEqual(changes(tree), firstRun);
});

test('a second run keeps the versions and targets that a person changed and adds what the backend lacks', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const options = { directory: 'packages/db', backend: 'apps/backend' };
  await prismaGenerator(tree, options);
  updateJson(
    tree,
    'apps/backend/package.json',
    (manifest: GeneratedManifest) => {
      manifest.dependencies['@prisma/client'] = '99.0.0';
      Reflect.deleteProperty(manifest.dependencies, 'pg');
      return manifest;
    },
  );
  updateJson(
    tree,
    'packages/db/package.json',
    (manifest: GeneratedManifest) => {
      manifest.dependencies['@prisma/client'] = '99.0.0';
      manifest.devDependencies.prisma = '99.0.0';
      manifest.nx.targets.up = { command: 'node up.ts' };
      return manifest;
    },
  );
  const backend = readManifest(tree, 'apps/backend/package.json');
  const db = readManifest(tree, 'packages/db/package.json');

  await prismaGenerator(tree, options);

  backend.dependencies.pg = appPackageVersions.pg;
  assert.deepEqual(readManifest(tree, 'apps/backend/package.json'), backend);
  assert.deepEqual(readManifest(tree, 'packages/db/package.json'), db);
});

test('a .env of the backend with a CONNECTION_STRING keeps its value', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const env = 'PORT=3000\nCONNECTION_STRING=postgresql://localhost/app\n';
  tree.write('apps/backend/.env', env);

  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });

  assert.equal(tree.read('apps/backend/.env', 'utf-8'), env);
});

test('a db package with no backend changes no other project', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const backendFiles = [
    'src/env.ts',
    'src/startup.ts',
    'src/server.ts',
    'package.json',
  ].map((path) => `apps/backend/${path}`);
  const before = backendFiles.map((path) => tree.read(path, 'utf-8'));

  await prismaGenerator(tree, { directory: 'packages/db' });

  assert.deepEqual(
    backendFiles.map((path) => tree.read(path, 'utf-8')),
    before,
  );
  assert.ok(!tree.exists('apps/backend/src/database.test.ts'));
});

test('a workspace with no app gets no app folder', async () => {
  const tree = generatorTree();

  await prismaGenerator(tree, { directory: 'packages/db' });

  assert.deepEqual(
    [...changes(tree).keys()].filter((path) => path.startsWith('apps/')),
    [],
  );
});

test('a db package outside the workspace globs is added to workspaces', async () => {
  const tree = generatorTree();

  await prismaGenerator(tree, { directory: 'apps/v2/db' });

  assert.ok(
    readManifest(tree, 'package.json').workspaces.includes('apps/v2/db'),
  );
  assert.match(
    tree.read('apps/v2/db/eslint.config.mjs', 'utf-8') ?? '',
    /from '\.\.\/\.\.\/\.\.\/eslint\.config\.mjs'/,
  );
});

test('a second run keeps the files of the package', async () => {
  const tree = generatorTree();
  await prismaGenerator(tree, { directory: 'packages/db' });
  const schema = `${tree.read('packages/db/schema.prisma', 'utf-8') ?? ''}// edited\n`;
  tree.write('packages/db/schema.prisma', schema);

  await prismaGenerator(tree, { directory: 'packages/db' });

  assert.equal(tree.read('packages/db/schema.prisma', 'utf-8'), schema);
});

test('a folder of another package stops the generator', async () => {
  const tree = generatorTree();
  writeJson(tree, 'packages/db/package.json', { name: '@acme/other' });

  await assert.rejects(prismaGenerator(tree, { directory: 'packages/db' }), {
    message: 'packages/db already belongs to @acme/other.',
  });
});

test('a backend that is not a node-app stops the generator', async () => {
  const tree = generatorTree();

  await assert.rejects(
    prismaGenerator(tree, { directory: 'packages/db', backend: 'apps/api' }),
    {
      message:
        'apps/api has no src/server.ts with the line "// @nx-target-name: serve", so it is not a node-app. Run @zukhruf/nx:node-app apps/api first.',
    },
  );
});

test('a backend whose image runs its source declares the db package, and no npm package of it', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend', bundler: 'none' });
  const { dependencies } = readManifest(tree, 'apps/backend/package.json');

  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });

  assert.deepEqual(
    readManifest(tree, 'apps/backend/package.json').dependencies,
    {
      ...dependencies,
      '@acme/db': '*',
    },
  );
});

test('a backend whose build has an executor of no server build stops the generator, which names both and the way out', async () => {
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
    prismaGenerator(tree, {
      directory: 'packages/db',
      backend: 'apps/backend',
    }),
    {
      message:
        "The build target of apps/backend has the executor @nx/webpack:webpack, so the generator does not know how its image gets the server's code. Run @zukhruf/nx:node-app apps/backend --bundler=esbuild|none to replace that target and the Dockerfile.",
    },
  );
});

void test.each(
  [
    ['src/env.ts', 'const env = z.object({\n'],
    [
      'src/testing/server.ts',
      "import { NodeCommand } from '@zukhruf/process';",
    ],
    ['src/testing/server.ts', '  const server = resources.use(\n'],
    ['src/testing/server.ts', "        HOST: '127.0.0.1',\n"],
    ['src/server.ts', "import './startup.ts';"],
    ['src/server.ts', '    await flushLogs();\n'],
  ] as const,
  ([path, marker]) =>
    test(`a backend whose ${path} has no ${JSON.stringify(marker)} stops the generator, which names both`, async () => {
      const tree = generatorTree();
      await nodeAppGenerator(tree, { directory: 'apps/backend' });
      const file = `apps/backend/${path}`;
      tree.write(file, (tree.read(file, 'utf-8') ?? '').replaceAll(marker, ''));

      await assert.rejects(
        prismaGenerator(tree, {
          directory: 'packages/db',
          backend: 'apps/backend',
        }),
        {
          message: `${file} has no ${JSON.stringify(marker)}, so the generator cannot wire the database into it.`,
        },
      );
    }),
);

test('what prisma writes lints clean under @zukhruf/eslint', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });

  assert.deepEqual(await lintManifests(tree), []);
});

test('the .env.example of the db package, and the .env written from it, set NODE_ENV=production', async () => {
  const tree = generatorTree();

  await prismaGenerator(tree, { directory: 'packages/db' });

  for (const path of ['packages/db/.env.example', 'packages/db/.env']) {
    assert.match(
      tree.read(path, 'utf-8') ?? '',
      /^# .+\nNODE_ENV=production$/m,
      path,
    );
  }
});

// This repo does not install prisma, so a module with the two exports stands
// in. Its env() throws for a variable with no value, as prisma/config does.
void test.each(
  [
    ['unset', {}, {}],
    ['empty', { CONNECTION_STRING: '', SHADOW_CONNECTION_STRING: '' }, {}],
    [
      'set',
      {
        CONNECTION_STRING: 'postgresql://localhost/app',
        SHADOW_CONNECTION_STRING: 'postgresql://localhost/shadow',
      },
      {
        url: 'postgresql://localhost/app',
        shadowDatabaseUrl: 'postgresql://localhost/shadow',
      },
    ],
  ] as const,
  ([state, variables, datasource]) =>
    test(`the datasource of prisma.config.ts when both variables are ${state}`, async (t) => {
      const tree = generatorTree();
      await prismaGenerator(tree, { directory: 'packages/db' });
      await using folder = await new TemporaryFiles().directory('zukhruf-nx-', {
        files: {
          'package.json': '{ "type": "module" }\n',
          'prisma.config.ts': generatedFile(
            tree,
            'packages/db/prisma.config.ts',
          ),
          'node_modules/prisma/package.json':
            '{ "name": "prisma", "type": "module", "exports": { "./config": "./config.js" } }\n',
          'node_modules/prisma/config.js': `export const defineConfig = (config) => config;
export function env(name) {
  if (!process.env[name]) throw new Error(name + ' is not set');
  return process.env[name];
}
`,
          'print.js': `import config from './prisma.config.ts';
console.log(JSON.stringify(config.datasource));
`,
        },
      });

      const run = await new Command(process.execPath, ['print.js'], {
        cwd: folder.path,
        env: variables,
        clock: globalThis,
      }).run({ signal: t.signal });

      assert.equal(run.exitCode, 0, run.output);
      assert.deepEqual(JSON.parse(run.stdout), datasource);
    }),
);
