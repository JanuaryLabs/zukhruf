import assert from 'node:assert/strict';
import { join } from 'node:path';

import {
  type NxJsonConfiguration,
  readJsonFile,
  updateJson,
  writeJson,
} from '@nx/devkit';
import { parse } from 'yaml';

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
  initializedTree,
} from '../../testing/generator-tree.ts';
import { lintManifests } from '../../testing/lint-manifests.ts';
import { captureLogs } from '../../testing/logger.ts';
import { asRecord } from '../compose.ts';
import { pluginName } from '../init/nx-json.ts';
import nodeAppGenerator from '../node-app/generator.ts';
import { cleanupStack } from '../node-app/source/server.ts';
import { appPackageVersions, zukhrufVersion } from '../versions.ts';
import prismaGenerator from './generator.ts';

const publishedPort = '127.0.0.1:${DATABASE_PORT:-0}:5432';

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

test('@zukhruf/nx/prisma goes before an @nx/js/tsx that an old node-app left last, since the order does not list it (#10171)', async () => {
  const tree = generatorTree();
  updateJson(tree, 'nx.json', (nxJson: NxJsonConfiguration) => ({
    ...nxJson,
    plugins: ['@zukhruf/nx/dataset', '@nx/js/tsx'],
  }));

  await prismaGenerator(tree, { directory: 'packages/db' });

  const names = readNxJson(tree).plugins.map(pluginName);
  assert.deepEqual(names.slice(-3), [
    '@zukhruf/nx/dataset',
    '@zukhruf/nx/prisma',
    '@nx/js/tsx',
  ]);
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

test('compose.yml runs the image of the deployed stack on 127.0.0.1, at the port option of the root env files, with a database of the scope', async () => {
  const tree = generatorTree('@meddit/source');

  await prismaGenerator(tree, { directory: 'packages/db', port: 5435 });

  const compose = tree.read('compose.yml', 'utf-8') ?? '';
  assert.match(compose, /^ {4}image: postgres:18-alpine$/m);
  assert.match(compose, /^ {6}- 127\.0\.0\.1:\$\{DATABASE_PORT:-0\}:5432$/m);
  for (const path of ['.env.example', '.env'])
    assert.match(
      generatedFile(tree, path),
      /^COMPOSE_PROFILES=database\nDATABASE_PORT=5435$/m,
    );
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
        'docker compose --file ../../compose.yml up --detach --wait database',
        'prisma migrate deploy',
      ],
      parallel: false,
      cwd: '{projectRoot}',
      env: {
        NODE_ENV: 'production',
        CONNECTION_STRING:
          'postgresql://postgres:postgres@127.0.0.1:5435/meddit',
        DATABASE_PORT: '5435',
      },
    },
  });
  assert.deepEqual(down, {
    command: 'docker compose --file ../../compose.yml down database',
    options: { cwd: '{projectRoot}' },
  });
});

test('a second db package with a database option names its own database in its up target, its env files and those of its backend, and the first package keeps the scope', async () => {
  const tree = generatorTree('@meddit/source');
  await nodeAppGenerator(tree, { directory: 'apps/evidence' });
  await prismaGenerator(tree, { directory: 'packages/db', port: 5435 });
  const database = generatedFile(tree, 'compose.yml').slice(
    generatedFile(tree, 'compose.yml').indexOf('  database:'),
  );

  await prismaGenerator(tree, {
    directory: 'packages/evidence-db',
    backend: 'apps/evidence',
    port: 5435,
    database: 'evidence',
  });

  const server = 'postgresql://postgres:postgres@127.0.0.1:5435';
  for (const [path, database] of [
    ['packages/db/package.json', 'meddit'],
    ['packages/db/.env.example', 'meddit'],
    ['packages/db/.env', 'meddit'],
    ['packages/evidence-db/package.json', 'evidence'],
    ['packages/evidence-db/.env.example', 'evidence'],
    ['packages/evidence-db/.env', 'evidence'],
    ['apps/evidence/.env.example', 'evidence'],
    ['apps/evidence/.env', 'evidence'],
  ] as const) {
    assert.deepEqual(
      generatedFile(tree, path).match(/postgresql:\/\/[^"\s]+/g),
      [`${server}/${database}`],
      path,
    );
  }
  assert.ok(generatedFile(tree, 'compose.yml').endsWith(database));
});

void test.each(['evidence', 'e2e_patient-notes', 'a'.repeat(63)], (database) =>
  test(`the first db package with the database option ${database} makes compose.yml create and check that database`, async () => {
    const tree = generatorTree();

    await prismaGenerator(tree, { directory: 'packages/db', database });

    const compose = generatedFile(tree, 'compose.yml');
    assert.match(compose, new RegExp(`^ {6}POSTGRES_DB: ${database}$`, 'm'));
    assert.match(compose, new RegExp(`- -d\\n\\s+- ${database}$`, 'm'));
  }),
);

void test.each(
  ['', 'Evidence', '2fa', 'evidence db', 'evidence?schema=x', 'a'.repeat(64)],
  (database) =>
    test(`the database option ${JSON.stringify(database)} stops the generator, which names it`, async () => {
      const tree = generatorTree();

      await assert.rejects(
        prismaGenerator(tree, { directory: 'packages/db', database }),
        {
          message: `The database ${JSON.stringify(database)} is not a lowercase name that starts with a letter and has at most 63 letters, digits, "_" and "-". Give another --database.`,
        },
      );
    }),
);

test('a later run with only a backend gives it the database and the port of the package, and warns of nothing', async () => {
  const tree = generatorTree('@meddit/source');
  await nodeAppGenerator(tree, { directory: 'apps/evidence' });
  await prismaGenerator(tree, { directory: 'packages/db', port: 5435 });
  await prismaGenerator(tree, {
    directory: 'packages/evidence-db',
    port: 5435,
    database: 'evidence',
  });

  const { warn } = await captureLogs(() =>
    prismaGenerator(tree, {
      directory: 'packages/evidence-db',
      backend: 'apps/evidence',
    }),
  );

  for (const path of ['apps/evidence/.env.example', 'apps/evidence/.env']) {
    assert.match(
      generatedFile(tree, path),
      /^CONNECTION_STRING=postgresql:\/\/postgres:postgres@127\.0\.0\.1:5435\/evidence$/m,
      path,
    );
  }
  assert.deepEqual(warn, []);
});

test('a later run with another --database and --port keeps those of the package, gives them to the backend, and says where to change them', async () => {
  const tree = generatorTree('@meddit/source');
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await prismaGenerator(tree, { directory: 'packages/db', port: 5435 });
  const files = ['package.json', '.env.example', '.env'].map(
    (file) => `packages/db/${file}`,
  );
  const before = files.map((path) => generatedFile(tree, path));

  const { warn } = await captureLogs(() =>
    prismaGenerator(tree, {
      directory: 'packages/db',
      backend: 'apps/backend',
      port: 5440,
      database: 'evidence',
    }),
  );

  assert.deepEqual(
    files.map((path) => generatedFile(tree, path)),
    before,
  );
  assert.match(
    generatedFile(tree, 'apps/backend/.env.example'),
    /^CONNECTION_STRING=postgresql:\/\/postgres:postgres@127\.0\.0\.1:5435\/meddit$/m,
  );
  assert.deepEqual(warn, [
    [
      'packages/db keeps its database meddit, because a second run changes no value that is there. For evidence, change CONNECTION_STRING in .env.example, .env and the up target, and in .env.example and .env of each backend that uses the package.',
    ],
    [
      'packages/db keeps its port 5435, because a second run changes no value that is there. For 5440, compose.yml, which runs the one server of every db package, must publish 5440: DATABASE_PORT in the root .env.example and .env. CONNECTION_STRING must name it in .env.example, .env and the up target of each db package, and in .env.example and .env of each backend that uses one.',
    ],
  ]);
});

test('a later run gives the backend the connection string that a person wrote into the up target, unchanged, and reads 5432 from a URL with no port', async () => {
  const tree = generatorTree('@meddit/source');
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await prismaGenerator(tree, { directory: 'packages/db', port: 5435 });
  const url =
    'postgresql://app:p%40ss@db.internal/patients?sslmode=require&schema=app';
  updateJson(
    tree,
    'packages/db/package.json',
    (manifest: GeneratedManifest) => {
      manifest.nx.targets.up = {
        command: 'prisma migrate deploy',
        options: { env: { CONNECTION_STRING: url } },
      };
      return manifest;
    },
  );

  const { warn } = await captureLogs(() =>
    prismaGenerator(tree, {
      directory: 'packages/db',
      backend: 'apps/backend',
      port: 5432,
      database: 'patients',
    }),
  );

  for (const path of ['apps/backend/.env.example', 'apps/backend/.env']) {
    assert.ok(
      generatedFile(tree, path)
        .split('\n')
        .includes(`CONNECTION_STRING=${url}`),
      path,
    );
  }
  assert.deepEqual(warn, []);
});

void test.each(
  [
    { state: 'has no CONNECTION_STRING', target: { command: 'node up.ts' } },
    {
      state: 'has a variable for its CONNECTION_STRING',
      target: {
        command: 'node up.ts',
        options: { env: { CONNECTION_STRING: '${DATABASE_URL}' } },
      },
    },
    {
      state: 'has a CONNECTION_STRING with no database name',
      target: {
        command: 'node up.ts',
        options: { env: { CONNECTION_STRING: 'postgresql://localhost' } },
      },
    },
    {
      state: 'has a CONNECTION_STRING with a broken escape in the name',
      target: {
        command: 'node up.ts',
        options: { env: { CONNECTION_STRING: 'postgresql://localhost/%zz' } },
      },
    },
  ],
  ({ state, target }) =>
    test(`a later run gives the backend the database of .env.example when the up target ${state}`, async () => {
      const tree = generatorTree('@meddit/source');
      await nodeAppGenerator(tree, { directory: 'apps/evidence' });
      await prismaGenerator(tree, { directory: 'packages/db', port: 5435 });
      await prismaGenerator(tree, {
        directory: 'packages/evidence-db',
        database: 'evidence',
      });
      updateJson(
        tree,
        'packages/evidence-db/package.json',
        (manifest: GeneratedManifest) => {
          manifest.nx.targets.up = target;
          return manifest;
        },
      );

      await prismaGenerator(tree, {
        directory: 'packages/evidence-db',
        backend: 'apps/evidence',
      });

      for (const path of ['apps/evidence/.env.example', 'apps/evidence/.env']) {
        assert.match(
          generatedFile(tree, path),
          /^CONNECTION_STRING=postgresql:\/\/postgres:postgres@127\.0\.0\.1:5435\/evidence$/m,
          path,
        );
      }
    }),
);

void test.each(
  [
    { given: '--backend', option: { backend: 'apps/backend' } },
    { given: '--database', option: { database: 'evidence' } },
    { given: '--port', option: { port: 5435 } },
  ],
  ({ given, option }) =>
    test(`a later run with ${given} stops when neither the up target nor .env.example has the database of the package, and writes nothing`, async () => {
      const tree = generatorTree('@meddit/source');
      await nodeAppGenerator(tree, { directory: 'apps/backend' });
      await prismaGenerator(tree, { directory: 'packages/db', port: 5435 });
      updateJson(
        tree,
        'packages/db/package.json',
        (manifest: GeneratedManifest) => {
          manifest.nx.targets.up = { command: 'node up.ts' };
          return manifest;
        },
      );
      tree.write('packages/db/.env.example', 'CONNECTION_STRING=\n');
      // init writes a missing one again, so it also shows a stop after init.
      tree.delete('.editorconfig');
      const before = changes(tree);

      await assert.rejects(
        prismaGenerator(tree, { directory: 'packages/db', ...option }),
        {
          message:
            'Neither the up target of packages/db nor packages/db/.env.example has a CONNECTION_STRING that is a Postgres URL with a database name, so the database of packages/db is not known. Put CONNECTION_STRING=postgresql://<user>:<password>@<host>:<port>/<database> into packages/db/.env.example.',
        },
      );

      assert.deepEqual(changes(tree), before);
    }),
);

test('a later run with no option on a package whose database is not known writes no service with a guessed port, and says which line to add', async () => {
  const tree = generatorTree('@meddit/source');
  await prismaGenerator(tree, { directory: 'packages/db', port: 5435 });
  updateJson(
    tree,
    'packages/db/package.json',
    (manifest: GeneratedManifest) => {
      manifest.nx.targets.up = { command: 'node up.ts' };
      return manifest;
    },
  );
  tree.write('packages/db/.env.example', 'CONNECTION_STRING=\n');
  tree.delete('compose.yml');
  const before = changes(tree);

  const { warn } = await captureLogs(() =>
    prismaGenerator(tree, { directory: 'packages/db' }),
  );

  assert.deepEqual(changes(tree), before);
  assert.deepEqual(warn, [
    [
      'compose.yml has no service database, and this run does not add it, because neither the up target of packages/db nor packages/db/.env.example has a CONNECTION_STRING that is a Postgres URL with a database name. To get the service, put CONNECTION_STRING=postgresql://postgres:postgres@127.0.0.1:<port>/<database> into the up target of packages/db, or into packages/db/.env.example when up has none, and run the generator again.',
    ],
  ]);
});

test('a later run writes a missing compose.yml with the port and the database of the package', async () => {
  const tree = generatorTree('@meddit/source');
  await prismaGenerator(tree, {
    directory: 'packages/db',
    port: 5435,
    database: 'patients',
  });
  const compose = generatedFile(tree, 'compose.yml');
  tree.delete('compose.yml');

  const { warn } = await captureLogs(() =>
    prismaGenerator(tree, { directory: 'packages/db' }),
  );

  assert.equal(generatedFile(tree, 'compose.yml'), compose);
  assert.deepEqual(warn, []);
});

test('a later run on a package with a remote database writes no missing service, and says why', async () => {
  const tree = generatorTree('@meddit/source');
  await prismaGenerator(tree, { directory: 'packages/db' });
  updateJson(
    tree,
    'packages/db/package.json',
    (manifest: GeneratedManifest) => {
      manifest.nx.targets.up = {
        command: 'prisma migrate deploy',
        options: {
          env: {
            CONNECTION_STRING: 'postgresql://app:pw@db.internal:6432/patients',
          },
        },
      };
      return manifest;
    },
  );
  tree.delete('compose.yml');

  const { warn } = await captureLogs(() =>
    prismaGenerator(tree, { directory: 'packages/db' }),
  );

  assert.ok(!tree.exists('compose.yml'));
  assert.deepEqual(warn, [
    [
      'compose.yml has no service database, and this run does not add it, because the CONNECTION_STRING of packages/db names a Postgres on another host. To get the service, put CONNECTION_STRING=postgresql://postgres:postgres@127.0.0.1:<port>/<database> into the up target of packages/db, or into packages/db/.env.example when up has none, and run the generator again.',
    ],
  ]);
});

test('a later run with another --port names only the files of the package and its backends when the package has a remote database', async () => {
  const tree = generatorTree('@meddit/source');
  await prismaGenerator(tree, { directory: 'packages/db', port: 5435 });
  updateJson(
    tree,
    'packages/db/package.json',
    (manifest: GeneratedManifest) => {
      manifest.nx.targets.up = {
        command: 'prisma migrate deploy',
        options: {
          env: {
            CONNECTION_STRING: 'postgresql://app:pw@db.internal:6432/patients',
          },
        },
      };
      return manifest;
    },
  );

  const { warn } = await captureLogs(() =>
    prismaGenerator(tree, { directory: 'packages/db', port: 5440 }),
  );

  assert.deepEqual(warn, [
    [
      'packages/db keeps its port 6432, because a second run changes no value that is there. For 5440, change CONNECTION_STRING in .env.example, .env and the up target, and in .env.example and .env of each backend that uses the package.',
    ],
  ]);
});

void test.each(
  [
    { state: 'has that port already', entry: '127.0.0.1:5435:5432' },
    { state: 'has a variable for its port', entry: '${PORT:-5432}:5432' },
  ],
  ({ state, entry }) =>
    test(`a later run with another --port wires the backend and says what the new port needs when compose.yml ${state}`, async () => {
      const tree = generatorTree('@meddit/source');
      await nodeAppGenerator(tree, { directory: 'apps/backend' });
      await prismaGenerator(tree, { directory: 'packages/db', port: 5432 });
      tree.write(
        'compose.yml',
        generatedFile(tree, 'compose.yml').replace(publishedPort, () => entry),
      );

      const { warn } = await captureLogs(() =>
        prismaGenerator(tree, {
          directory: 'packages/db',
          backend: 'apps/backend',
          port: 5435,
        }),
      );

      assert.match(
        generatedFile(tree, 'apps/backend/.env.example'),
        /^CONNECTION_STRING=postgresql:\/\/postgres:postgres@127\.0\.0\.1:5432\/meddit$/m,
      );
      assert.deepEqual(warn, [
        [
          'packages/db keeps its port 5432, because a second run changes no value that is there. For 5435, compose.yml, which runs the one server of every db package, must publish 5435: DATABASE_PORT in the root .env.example and .env. CONNECTION_STRING must name it in .env.example, .env and the up target of each db package, and in .env.example and .env of each backend that uses one.',
        ],
      ]);
    }),
);

test('a later run with another --database names the database of the package without the escapes of its URL', async () => {
  const tree = generatorTree('@meddit/source');
  await prismaGenerator(tree, { directory: 'packages/db' });
  updateJson(
    tree,
    'packages/db/package.json',
    (manifest: GeneratedManifest) => {
      manifest.nx.targets.up = {
        command: 'prisma migrate deploy',
        options: {
          env: { CONNECTION_STRING: 'postgresql://localhost/my%2Ddb' },
        },
      };
      return manifest;
    },
  );

  const { warn } = await captureLogs(() =>
    prismaGenerator(tree, { directory: 'packages/db', database: 'evidence' }),
  );

  assert.deepEqual(warn, [
    [
      'packages/db keeps its database my-db, because a second run changes no value that is there. For evidence, change CONNECTION_STRING in .env.example, .env and the up target, and in .env.example and .env of each backend that uses the package.',
    ],
  ]);
});

void test.each(
  [
    { path: 'my%2Ddb', written: 'my-db' },
    { path: 'null', written: 'null' },
    { path: "it's", written: "it's" },
    // Compose reads $$ as one $.
    { path: 'a%24b', written: 'a$$b' },
  ],
  ({ path, written }) =>
    test(`a later run writes a missing compose.yml whose YAML has the database ${written} for a URL that ends with /${path}`, async () => {
      const tree = generatorTree('@meddit/source');
      await prismaGenerator(tree, { directory: 'packages/db' });
      updateJson(
        tree,
        'packages/db/package.json',
        (manifest: GeneratedManifest) => {
          manifest.nx.targets.up = {
            command: 'prisma migrate deploy',
            options: {
              env: { CONNECTION_STRING: `postgresql://localhost/${path}` },
            },
          };
          return manifest;
        },
      );
      tree.delete('compose.yml');

      await prismaGenerator(tree, { directory: 'packages/db' });

      assert.partialDeepStrictEqual(parse(generatedFile(tree, 'compose.yml')), {
        services: {
          database: {
            environment: { POSTGRES_DB: written },
            healthcheck: {
              test: [
                'CMD',
                'pg_isready',
                '-h',
                '127.0.0.1',
                '-U',
                'postgres',
                '-d',
                written,
              ],
            },
          },
        },
      });
    }),
);

void test.each(
  [
    {
      source: 'the up target with a $ in its password, written as %24',
      target: {
        command: 'prisma migrate deploy',
        options: {
          env: {
            CONNECTION_STRING: 'postgresql://app:p$ss@db.internal/patients',
          },
        },
      },
      expected: 'postgresql://app:p%24ss@db.internal/patients',
    },
    {
      source: '.env.example with a variable that Nx expands, as it is there',
      target: { command: 'node up.ts' },
      expected: 'postgresql://app:${DB_PASSWORD}@db.internal/patients',
    },
  ],
  ({ source, target, expected }) =>
    test(`a later run gives the env files of the backend the connection string of ${source}`, async () => {
      const tree = generatorTree('@meddit/source');
      await nodeAppGenerator(tree, { directory: 'apps/backend' });
      await prismaGenerator(tree, { directory: 'packages/db' });
      updateJson(
        tree,
        'packages/db/package.json',
        (manifest: GeneratedManifest) => {
          manifest.nx.targets.up = target;
          return manifest;
        },
      );
      tree.write(
        'packages/db/.env.example',
        'CONNECTION_STRING=postgresql://app:${DB_PASSWORD}@db.internal/patients\n',
      );

      await prismaGenerator(tree, {
        directory: 'packages/db',
        backend: 'apps/backend',
      });

      for (const path of ['apps/backend/.env.example', 'apps/backend/.env']) {
        assert.ok(
          generatedFile(tree, path)
            .split('\n')
            .includes(`CONNECTION_STRING=${expected}`),
          path,
        );
      }
    }),
);

test('a folder with a prisma.config.ts and no package.json stops the generator, which writes nothing', async () => {
  const tree = generatorTree('@meddit/source');
  await prismaGenerator(tree, { directory: 'packages/db' });
  const { nx } = readManifest(tree, 'packages/db/package.json');
  tree.delete('packages/db/package.json');
  writeJson(tree, 'packages/db/project.json', {
    name: '@meddit/db',
    targets: nx.targets,
  });
  // init writes a missing one again, so it also shows a stop after init.
  tree.delete('.editorconfig');
  const before = changes(tree);

  await assert.rejects(prismaGenerator(tree, { directory: 'packages/db' }), {
    message:
      'packages/db has a prisma.config.ts and no package.json, so a new db package would replace its files. Give it a package.json with the name @meddit/db, or run the generator with another directory.',
  });

  assert.deepEqual(changes(tree), before);
});

test('a later run gives the backend the connection string of an up target that a person moved to project.json', async () => {
  const tree = generatorTree('@meddit/source');
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await prismaGenerator(tree, { directory: 'packages/db' });
  const { nx: _nx, ...manifest } = readManifest(
    tree,
    'packages/db/package.json',
  );
  writeJson(tree, 'packages/db/package.json', manifest);
  const url = 'postgresql://postgres:postgres@127.0.0.1:5432/patients';
  writeJson(tree, 'packages/db/project.json', {
    name: '@meddit/db',
    targets: {
      up: {
        command: 'prisma migrate deploy',
        options: { env: { CONNECTION_STRING: url } },
      },
    },
  });

  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });

  for (const path of ['apps/backend/.env.example', 'apps/backend/.env']) {
    assert.ok(
      generatedFile(tree, path)
        .split('\n')
        .includes(`CONNECTION_STRING=${url}`),
      path,
    );
  }
});

// nx g gives a generator each default of its schema, so a default port would
// reach a second run as if the person had asked for it.
test('the schema gives no port of its own', () => {
  const schema = readJsonFile<{ properties: { port: { default?: number } } }>(
    join(import.meta.dirname, 'schema.json'),
  );

  assert.equal(schema.properties.port.default, undefined);
});

void test.each(
  [
    { given: 'no --database', option: {} },
    { given: '--database meddit', option: { database: 'meddit' } },
  ],
  ({ given, option }) =>
    test(`a second db package with ${given} stops before it shares the database of the first, and writes nothing`, async () => {
      const tree = generatorTree('@meddit/source');
      await prismaGenerator(tree, { directory: 'packages/db', port: 5435 });
      // init writes a missing one again, so it also shows a stop after init.
      tree.delete('.editorconfig');
      const before = changes(tree);

      await assert.rejects(
        prismaGenerator(tree, {
          directory: 'packages/evidence-db',
          port: 5435,
          ...option,
        }),
        {
          message:
            'packages/db already has the database "meddit" on the local Postgres, and the up target of packages/evidence-db would apply its migrations to it. Give packages/evidence-db a database of its own with --database <name>.',
        },
      );

      assert.deepEqual(changes(tree), before);
    }),
);

test('a second db package stops before it shares the database of a first one whose up target a person replaced', async () => {
  const tree = generatorTree('@meddit/source');
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });
  updateJson(
    tree,
    'packages/db/package.json',
    (manifest: GeneratedManifest) => {
      manifest.nx.targets.up = { command: 'node up.ts' };
      return manifest;
    },
  );

  await assert.rejects(
    prismaGenerator(tree, { directory: 'packages/evidence-db' }),
    {
      message:
        'packages/db already has the database "meddit" on the local Postgres, and the up target of packages/evidence-db would apply its migrations to it. Give packages/evidence-db a database of its own with --database <name>.',
    },
  );
});

test('a second db package stops before it shares the database of a first one whose targets a person moved to project.json', async () => {
  const tree = generatorTree('@meddit/source');
  await prismaGenerator(tree, { directory: 'packages/db' });
  const { nx, ...manifest } = readManifest(tree, 'packages/db/package.json');
  writeJson(tree, 'packages/db/package.json', manifest);
  writeJson(tree, 'packages/db/project.json', {
    name: '@meddit/db',
    targets: nx.targets,
  });
  // So only the target names the database.
  tree.write('packages/db/.env.example', 'CONNECTION_STRING=\n');

  await assert.rejects(
    prismaGenerator(tree, { directory: 'packages/evidence-db' }),
    { message: /^packages\/db already has the database "meddit"/ },
  );
});

test('a second db package stops before it shares the database of a first one whose up target a person deleted', async () => {
  const tree = generatorTree('@meddit/source');
  await prismaGenerator(tree, { directory: 'packages/db' });
  updateJson(
    tree,
    'packages/db/package.json',
    (manifest: GeneratedManifest) => {
      delete manifest.nx.targets['up'];
      return manifest;
    },
  );

  await assert.rejects(
    prismaGenerator(tree, { directory: 'packages/evidence-db' }),
    { message: /^packages\/db already has the database "meddit"/ },
  );
});

test('a second db package stops before it shares a database whose name has an escape in the URL of the first one', async () => {
  const tree = generatorTree('@meddit/source');
  await prismaGenerator(tree, { directory: 'packages/db' });
  updateJson(
    tree,
    'packages/db/package.json',
    (manifest: GeneratedManifest) => {
      manifest.nx.targets.up = {
        command: 'prisma migrate deploy',
        options: {
          env: { CONNECTION_STRING: 'postgresql://localhost/my%2Ddb' },
        },
      };
      return manifest;
    },
  );

  await assert.rejects(
    prismaGenerator(tree, {
      directory: 'packages/evidence-db',
      database: 'my-db',
    }),
    { message: /^packages\/db already has the database "my-db"/ },
  );
});

test('a backend that names a database does not stop a new db package with that database', async () => {
  const tree = generatorTree('@meddit/source');
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const url = 'postgresql://postgres:postgres@127.0.0.1:5432/meddit';
  tree.write('apps/backend/.env.example', `CONNECTION_STRING=${url}\n`);

  await prismaGenerator(tree, { directory: 'packages/db', port: 5432 });

  assert.ok(
    generatedFile(tree, 'packages/db/.env.example')
      .split('\n')
      .includes(`CONNECTION_STRING=${url}`),
  );
});

void test.each(
  [
    'mysql://root:pw@localhost/acme',
    'postgresql://app:pw@db.internal:5432/acme',
  ],
  (url) =>
    test(`a project whose up target has ${url} does not stop a new db package with the database acme`, async () => {
      // init lists the workspaces, so Nx sees the project.
      const tree = await initializedTree();
      writeJson(tree, 'packages/legacy/package.json', {
        name: '@acme/legacy',
        nx: {
          targets: {
            up: {
              command: 'node migrate.ts',
              options: { env: { CONNECTION_STRING: url } },
            },
          },
        },
      });

      await prismaGenerator(tree, { directory: 'packages/db', port: 5432 });

      assert.match(
        generatedFile(tree, 'packages/db/.env.example'),
        /^CONNECTION_STRING=postgresql:\/\/postgres:postgres@127\.0\.0\.1:5432\/acme$/m,
      );
    }),
);

void test.each(
  ['postgres://localhost/acme', 'postgresql://app:pw@[::1]:5440/acme'],
  (url) =>
    test(`a project whose up target has ${url} stops a new db package with the database acme`, async () => {
      // init lists the workspaces, so Nx sees the project.
      const tree = await initializedTree();
      writeJson(tree, 'packages/legacy/package.json', {
        name: '@acme/legacy',
        nx: {
          targets: {
            up: {
              command: 'node migrate.ts',
              options: { env: { CONNECTION_STRING: url } },
            },
          },
        },
      });

      await assert.rejects(
        prismaGenerator(tree, { directory: 'packages/db' }),
        {
          message:
            'packages/legacy already has the database "acme" on the local Postgres, and the up target of packages/db would apply its migrations to it. Give packages/db a database of its own with --database <name>.',
        },
      );
    }),
);

void test.each(
  [
    { given: 'no --port', entry: publishedPort, option: {} },
    {
      given: 'the same --port',
      entry: publishedPort,
      option: { port: 5435 },
    },
    {
      given: 'no --port and the short ports entry',
      entry: '5435:5432',
      option: {},
    },
  ],
  ({ given, entry, option }) =>
    test(`a second db package with ${given} gets the port of the compose.yml that is there`, async () => {
      const tree = generatorTree('@meddit/source');
      await prismaGenerator(tree, { directory: 'packages/db', port: 5435 });
      const compose = generatedFile(tree, 'compose.yml').replace(
        publishedPort,
        () => entry,
      );
      tree.write('compose.yml', compose);

      await prismaGenerator(tree, {
        directory: 'packages/evidence-db',
        database: 'evidence',
        ...option,
      });

      for (const file of ['package.json', '.env.example', '.env']) {
        assert.deepEqual(
          generatedFile(tree, `packages/evidence-db/${file}`).match(
            /postgresql:\/\/[^"\s]+/g,
          ),
          ['postgresql://postgres:postgres@127.0.0.1:5435/evidence'],
          file,
        );
      }
      assert.equal(generatedFile(tree, 'compose.yml'), compose);
    }),
);

test('a new db package with another --port than compose.yml stops, and writes nothing', async () => {
  const tree = generatorTree('@meddit/source');
  await prismaGenerator(tree, { directory: 'packages/db', port: 5435 });
  // init writes a missing one again, so it also shows a stop after init.
  tree.delete('.editorconfig');
  const before = changes(tree);

  await assert.rejects(
    prismaGenerator(tree, {
      directory: 'packages/evidence-db',
      database: 'evidence',
      port: 5440,
    }),
    {
      message:
        'compose.yml runs the Postgres of the workspace on port 5435, and --port is 5440. The workspace has one server, which every db package uses. Leave out --port to use port 5435.',
    },
  );

  assert.deepEqual(changes(tree), before);
});

test('.gitignore gets one heading for the clients of all db packages, and a second run adds nothing', async () => {
  const tree = generatorTree();
  tree.write('.gitignore', '# Playwright MCP snapshots\n.playwright-mcp/\n');
  await prismaGenerator(tree, { directory: 'packages/db' });
  const evidence = { directory: 'packages/evidence-db', database: 'evidence' };

  await prismaGenerator(tree, evidence);

  const ignored = generatedFile(tree, '.gitignore');
  assert.match(
    ignored,
    /[^\n]\n\n# The Prisma clients that the generate targets write\npackages\/evidence-db\/src\/prisma\npackages\/db\/src\/prisma\n$/,
  );
  await prismaGenerator(tree, evidence);
  await prismaGenerator(tree, { directory: 'packages/db' });
  assert.equal(generatedFile(tree, '.gitignore'), ignored);
});

test('an edited copy of the heading in .gitignore stays, and the line of a new db package goes under the heading itself', async () => {
  const tree = generatorTree();
  await prismaGenerator(tree, { directory: 'packages/db' });
  const heading = '# The Prisma clients that the generate targets write';
  const edited = `${heading} (note)\n${generatedFile(tree, '.gitignore')}`;
  tree.write('.gitignore', edited);

  await prismaGenerator(tree, {
    directory: 'packages/evidence-db',
    database: 'evidence',
  });

  assert.equal(
    generatedFile(tree, '.gitignore'),
    edited.replace(
      `\n${heading}\n`,
      `\n${heading}\npackages/evidence-db/src/prisma\n`,
    ),
  );
});

test('an ignore line that .gitignore has with no heading stays where it is, and a new db package starts the heading', async () => {
  const tree = generatorTree();
  await prismaGenerator(tree, { directory: 'packages/db' });
  const heading = '\n# The Prisma clients that the generate targets write\n';
  // The line of an older version: at the end, under the last heading.
  const older = generatedFile(tree, '.gitignore').replace(heading, '');
  tree.write('.gitignore', older);

  await prismaGenerator(tree, { directory: 'packages/db' });
  const rerun = generatedFile(tree, '.gitignore');
  await prismaGenerator(tree, {
    directory: 'packages/evidence-db',
    database: 'evidence',
  });

  assert.equal(rerun, older);
  assert.equal(
    generatedFile(tree, '.gitignore'),
    `${older}${heading}packages/evidence-db/src/prisma\n`,
  );
});

void test.each(['null', 'true'], (database) =>
  test(`compose.yml creates a database with the name ${database}, which YAML reads as a string`, async () => {
    const tree = generatorTree();

    await prismaGenerator(tree, { directory: 'packages/db', database });

    assert.partialDeepStrictEqual(parse(generatedFile(tree, 'compose.yml')), {
      services: { database: { environment: { POSTGRES_DB: database } } },
    });
  }),
);

test('a compose.yml with a database service and no published port stops a new db package, and stays', async () => {
  const tree = generatorTree();
  tree.write(
    'compose.yml',
    'services:\n  database:\n    image: postgres:18-alpine\n',
  );
  const before = changes(tree);

  await assert.rejects(
    prismaGenerator(tree, { directory: 'packages/db', port: 5435 }),
    {
      message:
        'The service "database" of compose.yml has no ports entry such as \'127.0.0.1:5432:5432\', so the port of the local Postgres is not known. Give it that entry, with the port that Postgres gets on this machine.',
    },
  );

  assert.deepEqual(changes(tree), before);
});

test('a compose.yml that a person wrote gets the services and the volume, and keeps its own with their comments', async () => {
  const tree = generatorTree();
  const own = `# Our stack.
services:
  # The cache.
  redis:
    image: 'redis:8-alpine' # the newest
`;
  const volumes = `
# Kept between runs.
volumes:
  redis: {}
`;
  tree.write('compose.yml', own + volumes);

  await prismaGenerator(tree, { directory: 'packages/db' });

  const compose = generatedFile(tree, 'compose.yml');
  assert.ok(compose.startsWith(own), compose);
  assert.ok(compose.endsWith(`${volumes}  database: {}\n`), compose);
  assert.deepEqual(
    Object.keys(asRecord(asRecord(parse(compose))?.['services']) ?? {}),
    ['redis', 'database', 'migrate', 'migrate-build', 'migrate-build-off'],
  );
});

test('the first db package gets the port of a DATABASE_PORT that the root .env.example has', async () => {
  const tree = generatorTree();
  tree.write('.env.example', 'DATABASE_PORT=5440\n');

  await prismaGenerator(tree, { directory: 'packages/db' });

  assert.match(
    generatedFile(tree, 'packages/db/.env.example'),
    /^CONNECTION_STRING=postgresql:\/\/postgres:postgres@127\.0\.0\.1:5440\/acme$/m,
  );
});

void test.each(
  [
    { form: 'a host address', ports: "['0.0.0.0:5435:5432']" },
    { form: 'its protocol', ports: "['5435:5432/tcp']" },
    { form: 'the long form', ports: '[{ target: 5432, published: 5435 }]' },
    {
      form: 'the long form with text',
      ports: "[{ target: 5432, published: '5435', protocol: tcp }]",
    },
    { form: 'another port before it', ports: "['8080:80', '5435:5432']" },
    { form: 'an alias', ports: '*ports' },
    { form: 'the default of a variable', ports: "['${PORT:-5435}:5432']" },
    {
      form: 'an entry for each loopback address',
      ports: "['127.0.0.1:5435:5432', '[::1]:5435:5432']",
    },
    {
      form: 'another port on a LAN address',
      ports: "['192.168.1.5:5436:5432', '127.0.0.1:5435:5432']",
    },
    {
      form: 'two entries of one port',
      ports: "['5435:5432', '127.0.0.1:5435:5432']",
    },
  ],
  ({ form, ports }) =>
    test(`a new db package gets the port that compose.yml publishes with ${form}`, async () => {
      const tree = generatorTree();
      tree.write(
        'compose.yml',
        `x-ports: &ports ['5435:5432']\nservices:\n  database:\n    ports: ${ports}\n`,
      );

      await prismaGenerator(tree, { directory: 'packages/db' });

      assert.match(
        generatedFile(tree, 'packages/db/.env.example'),
        /^CONNECTION_STRING=postgresql:\/\/postgres:postgres@127\.0\.0\.1:5435\/acme$/m,
      );
    }),
);

test('a new db package gets the port of a database service that takes its ports through a YAML merge key', async () => {
  const tree = generatorTree();
  tree.write(
    'compose.yml',
    "x-postgres: &postgres\n  ports: ['5435:5432']\nservices:\n  database:\n    <<: *postgres\n",
  );

  await prismaGenerator(tree, { directory: 'packages/db' });

  assert.match(
    generatedFile(tree, 'packages/db/.env.example'),
    /^CONNECTION_STRING=postgresql:\/\/postgres:postgres@127\.0\.0\.1:5435\/acme$/m,
  );
});

void test.each(
  [
    { form: 'a variable that has no value', ports: ['${PORT}:5432'] },
    { form: 'a range of host ports', ports: ['5435-5440:5432'] },
    { form: 'no host port', ports: ['5432'] },
    { form: 'two host ports', ports: ['5435:5432', '5436:5432'] },
    { form: 'only UDP', ports: ['5435:5432/udp'] },
    {
      form: 'host port 0, for which Docker takes a free one',
      ports: ['0:5432'],
    },
    { form: 'the long form and no host port', ports: [{ target: '5432' }] },
    { form: 'only a LAN address', ports: ['192.168.1.5:5435:5432'] },
    { form: 'only the IPv6 loopback address', ports: ['[::1]:5435:5432'] },
    {
      form: 'the long form and a LAN address',
      ports: [{ target: '5432', published: '5435', host_ip: '192.168.1.5' }],
    },
  ],
  ({ form, ports }) =>
    test(`a compose.yml that publishes the database with ${form} stops a new db package with an error that quotes it, and nothing is written`, async () => {
      const tree = generatorTree();
      // JSON is YAML too.
      writeJson(tree, 'compose.yml', { services: { database: { ports } } });
      const before = changes(tree);

      await assert.rejects(
        prismaGenerator(tree, { directory: 'packages/db' }),
        {
          message: `The service "database" of compose.yml has the ports ${ports.map((entry) => JSON.stringify(entry)).join(', ')}, which give port 5432 of the container no single fixed port on 127.0.0.1, so the port of the local Postgres is not known. Give it one entry for 5432, such as '127.0.0.1:5432:5432', with the port that Postgres gets on this machine. A variable of the entry needs its value in the root .env.example.`,
        },
      );

      assert.deepEqual(changes(tree), before);
    }),
);

void test.each(
  [
    {
      error: 'an open bracket',
      compose: 'services: [oops\n',
      reason: 'Flow sequence in block collection must be',
    },
    {
      error: 'an alias with no anchor',
      compose: 'services:\n  database:\n    ports: *ports\n',
      reason: 'Unresolved alias',
    },
  ],
  ({ error, compose, reason }) =>
    test(`a compose.yml with ${error} stops a new db package with the message of the YAML parser, and nothing is written`, async () => {
      const tree = generatorTree();
      tree.write('compose.yml', compose);
      const before = changes(tree);

      await assert.rejects(
        prismaGenerator(tree, { directory: 'packages/db' }),
        {
          message: new RegExp(`^compose\\.yml is not valid YAML: ${reason}`),
        },
      );

      assert.deepEqual(changes(tree), before);
    }),
);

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
  assert.doesNotMatch(dockerfile, /^#\s*syntax\s*=/im);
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

test('a second run leaves the one line of server.ts that disconnects the database', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const wire = () =>
    prismaGenerator(tree, {
      directory: 'packages/db',
      backend: 'apps/backend',
    });

  await wire();
  await wire();

  assert.equal(
    tree
      .read('apps/backend/src/server.ts', 'utf-8')
      ?.match(/prisma\.\$disconnect\(\)/g)?.length,
    1,
  );
});

test('a backend connects to the database before it serves and disconnects after the last request', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
    port: 5432,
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
  assert.doesNotMatch(startup, /env\.ts'/);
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
    /^ {2}cleanup\.defer\(flushLogs\);\n {2}\/\/.*\n {2}cleanup\.defer\(shutdownTelemetry\);\n {2}cleanup\.defer\(\(\) => prisma\.\$disconnect\(\)\);\n {2}const server = cleanup\.use\($/m,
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

  const harness = tree.read('apps/backend/src/testing/stack.ts', 'utf-8') ?? '';
  assert.match(harness, /^import \{ migrated \} from '@acme\/db\/testing';$/m);
  // The stack disposes the last resource first.
  assert.match(
    harness,
    /resources\.use\(await migrated\.database\(\{ signal \}\)\);\n.*\n.*\.host = 'postgres:5432';\n\s+const stack = resources\.use\(/,
  );
  assert.match(
    harness,
    /^ {8}containers: \{ postgres: database\.containerId \},$/m,
  );
  assert.match(
    harness,
    /^ {10}BACKEND_CONNECTION_STRING: connectionString\.href,$/m,
  );
});

test('a backend with no test harness stops the generator', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  tree.delete('apps/backend/src/testing/stack.ts');

  await assert.rejects(
    prismaGenerator(tree, {
      directory: 'packages/db',
      backend: 'apps/backend',
    }),
    {
      message:
        'apps/backend has no src/testing/stack.ts, so its tests start no stack. Run @zukhruf/nx:node-app apps/backend first.',
    },
  );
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
      command: 'docker compose up --build --watch backend',
      dependsOn: ['pull-base-image', '...', '^up'],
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
    ['src/testing/stack.ts', "import { TemporaryFiles } from '@zukhruf/fs';\n"],
    ['src/testing/stack.ts', '  const stack = resources.use(\n'],
    ['src/testing/stack.ts', '        variables: {\n'],
    [
      'src/testing/stack.ts',
      "          BACKEND_ENV_FILE: join(envFile.path, '.env'),\n",
    ],
    ['src/server.ts', "import './startup.ts';"],
    ['src/server.ts', cleanupStack],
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
