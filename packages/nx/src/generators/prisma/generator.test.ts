import assert from 'node:assert/strict';

import { updateJson, writeJson } from '@nx/devkit';
import { parse } from 'yaml';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

import {
  type GeneratedManifest,
  readManifest,
} from '../../testing/generated-json.ts';
import {
  changes,
  generatedFile,
  generatorTree,
  initializedTree,
} from '../../testing/generator-tree.ts';
import { captureLogs } from '../../testing/logger.ts';
import nodeAppGenerator from '../node-app/generator.ts';
import { appPackageVersions } from '../versions.ts';
import prismaGenerator from './generator.ts';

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

test('the database option "evidence?schema=x" stops the generator, which names it', async () => {
  const tree = generatorTree();

  await assert.rejects(
    prismaGenerator(tree, {
      directory: 'packages/db',
      database: 'evidence?schema=x',
    }),
    {
      message:
        'The database "evidence?schema=x" is not a lowercase name that starts with a letter and has at most 63 letters, digits, "_" and "-". Give another --database.',
    },
  );
});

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

test('a later run gives the backend the database of .env.example when the up target has a variable for its CONNECTION_STRING', async () => {
  const target = {
    command: 'node up.ts',
    options: { env: { CONNECTION_STRING: '${DATABASE_URL}' } },
  };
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
});

test('a later run with --backend stops when neither the up target nor .env.example has the database of the package, and writes nothing', async () => {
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
    prismaGenerator(tree, {
      directory: 'packages/db',
      backend: 'apps/backend',
    }),
    {
      message:
        'Neither the up target of packages/db nor packages/db/.env.example has a CONNECTION_STRING that is a Postgres URL with a database name, so the database of packages/db is not known. Put CONNECTION_STRING=postgresql://<user>:<password>@<host>:<port>/<database> into packages/db/.env.example.',
    },
  );

  assert.deepEqual(changes(tree), before);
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

test('a later run writes a missing compose.yml whose YAML has the database a$$b for a URL that ends with /a%24b', async () => {
  const tree = generatorTree('@meddit/source');
  await prismaGenerator(tree, { directory: 'packages/db' });
  updateJson(
    tree,
    'packages/db/package.json',
    (manifest: GeneratedManifest) => {
      manifest.nx.targets.up = {
        command: 'prisma migrate deploy',
        options: {
          env: { CONNECTION_STRING: 'postgresql://localhost/a%24b' },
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
        environment: { POSTGRES_DB: 'a$$b' },
        healthcheck: {
          test: [
            'CMD',
            'pg_isready',
            '-h',
            '127.0.0.1',
            '-U',
            'postgres',
            '-d',
            'a$$b',
          ],
        },
      },
    },
  });
});

test('a later run gives the env files of the backend the connection string of the up target with a $ in its password, written as %24', async () => {
  const target = {
    command: 'prisma migrate deploy',
    options: {
      env: {
        CONNECTION_STRING: 'postgresql://app:p$ss@db.internal/patients',
      },
    },
  };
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
        .includes(
          'CONNECTION_STRING=postgresql://app:p%24ss@db.internal/patients',
        ),
      path,
    );
  }
});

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

test('a second db package with no --database stops before it shares the database of the first, and writes nothing', async () => {
  const tree = generatorTree('@meddit/source');
  await prismaGenerator(tree, { directory: 'packages/db', port: 5435 });
  // init writes a missing one again, so it also shows a stop after init.
  tree.delete('.editorconfig');
  const before = changes(tree);

  await assert.rejects(
    prismaGenerator(tree, {
      directory: 'packages/evidence-db',
      port: 5435,
    }),
    {
      message:
        'packages/db already has the database "meddit" on the local Postgres, and the up target of packages/evidence-db would apply its migrations to it. Give packages/evidence-db a database of its own with --database <name>.',
    },
  );

  assert.deepEqual(changes(tree), before);
});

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

test('a second db package with no --port gets the port of the compose.yml that is there', async () => {
  const tree = generatorTree('@meddit/source');
  await prismaGenerator(tree, { directory: 'packages/db', port: 5435 });
  const compose = generatedFile(tree, 'compose.yml');

  await prismaGenerator(tree, {
    directory: 'packages/evidence-db',
    database: 'evidence',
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
});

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

test('compose.yml creates a database with the name null, which YAML reads as a string', async () => {
  const tree = generatorTree();

  await prismaGenerator(tree, { directory: 'packages/db', database: 'null' });

  assert.partialDeepStrictEqual(parse(generatedFile(tree, 'compose.yml')), {
    services: { database: { environment: { POSTGRES_DB: 'null' } } },
  });
});

void test.each(
  [
    { form: 'the long form', ports: '[{ target: 5432, published: 5435 }]' },
    { form: 'the default of a variable', ports: "['${PORT:-5435}:5432']" },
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

test('a compose.yml that publishes the database with only a LAN address stops a new db package with an error that quotes it, and nothing is written', async () => {
  const ports = ['192.168.1.5:5435:5432'];
  const tree = generatorTree();
  // JSON is YAML too.
  writeJson(tree, 'compose.yml', { services: { database: { ports } } });
  const before = changes(tree);

  await assert.rejects(prismaGenerator(tree, { directory: 'packages/db' }), {
    message: `The service "database" of compose.yml has the ports ${ports.map((entry) => JSON.stringify(entry)).join(', ')}, which give port 5432 of the container no single fixed port on 127.0.0.1, so the port of the local Postgres is not known. Give it one entry for 5432, such as '127.0.0.1:5432:5432', with the port that Postgres gets on this machine. A variable of the entry needs its value in the root .env.example.`,
  });

  assert.deepEqual(changes(tree), before);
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

test('a backend whose src/server.ts has no "import \'./startup.ts\';" stops the generator, which names both', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const file = 'apps/backend/src/server.ts';
  tree.write(
    file,
    (tree.read(file, 'utf-8') ?? '').replaceAll("import './startup.ts';", ''),
  );

  await assert.rejects(
    prismaGenerator(tree, {
      directory: 'packages/db',
      backend: 'apps/backend',
    }),
    {
      message: `${file} has no "import './startup.ts';", so the generator cannot wire the database into it.`,
    },
  );
});

// This repo does not install prisma, so a module with the two exports stands
// in. Its env() throws for a variable with no value, as prisma/config does.
void test.each(
  [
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
