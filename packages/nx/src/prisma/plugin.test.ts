import assert from 'node:assert/strict';
import { chmod, rm } from 'node:fs/promises';
import { dirname, extname, join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { windowsPlugin } from '../testing/windows-plugin.ts';
import {
  projectJson,
  workspace as temporaryWorkspace,
} from '../testing/workspace.ts';

const pluginEntry = fileURLToPath(import.meta.resolve('@zukhruf/nx/prisma'));

interface Target {
  options: { command: string; cwd: string };
  cache?: boolean;
  inputs?: unknown[];
  outputs?: string[];
  dependsOn?: string[];
}

// A `prisma` on the PATH of the tasks that logs each call to `prisma.log` in
// the workspace root, and for `migrate diff` the shadow database URL that
// prisma.config.ts reads, and for `migrate deploy` the database URL;
// `generate` writes a client into `src/prisma`, as
// the generator block of `schema` below says.
const fakePrisma = (root: string) => `#!/bin/sh
echo "prisma $*" >> "${root}/prisma.log"
if [ "$1 $2" = "migrate diff" ]; then echo "SHADOW_CONNECTION_STRING=\${SHADOW_CONNECTION_STRING-unset}" >> "${root}/prisma.log"; fi
if [ "$1 $2" = "migrate deploy" ]; then echo "CONNECTION_STRING=\${CONNECTION_STRING-unset}" >> "${root}/prisma.log"; fi
if [ "$1" = generate ]; then mkdir -p src/prisma && echo client > src/prisma/client.ts; fi
`;

const installed = {
  'node_modules/prisma': { version: '7.10.1', license: 'Apache-2.0' },
  'node_modules/@prisma/client': { version: '7.10.1', license: 'Apache-2.0' },
};

// Nx linked from zukhruf, `prisma` and `@prisma/client` in the lockfile, the
// fake `prisma`, and the plugin entry in `nx.json`.
async function workspace(
  signal: AbortSignal,
  files: Record<string, string>,
  plugin: string = pluginEntry,
  links: string[] = [],
) {
  const probe = await temporaryWorkspace<Target>({
    files,
    plugins: [plugin],
    links: ['nx', ...links],
    packages: installed,
    signal,
  });
  await probe.write('node_modules/.bin/prisma', fakePrisma(probe.path));
  await chmod(join(probe.path, 'node_modules/.bin/prisma'), 0o755);
  return probe;
}

const prismaConfig =
  "import { defineConfig } from 'prisma/config';\n\nexport default defineConfig({ schema: '.' });\n";
const schema = (output?: string) =>
  `generator client {\n  provider = "prisma-client"\n${output === undefined ? '' : `  output   = "${output}"\n`}}\n\ndatasource db {\n  provider = "postgresql"\n}\n`;
const model = 'model User {\n  id Int @id\n}\n';
const envSchema = `# @defaultRequired=true
# ---
# @sensitive
CONNECTION_STRING=exec(\`printf postgres://from-schema\`)
`;

test('a project with prisma.config.ts gets generate, migrate, migrate:check, migrate:create, deploy, reset and pull', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/db/project.json': projectJson('db'),
    'packages/db/prisma.config.ts': prismaConfig,
    'packages/db/schema.prisma': schema('src/prisma'),
    'packages/db/models/user.prisma': model,
  });

  const targets = await probe.targets('db');

  const cwd = 'packages/db';
  assert.partialDeepStrictEqual(targets, {
    generate: {
      options: { command: 'prisma generate', cwd },
      cache: true,
      inputs: [
        '{projectRoot}/**/*.prisma',
        '{projectRoot}/prisma.config.ts',
        { externalDependencies: ['prisma', '@prisma/client'] },
      ],
      outputs: ['{projectRoot}/src/prisma'],
    },
    migrate: {
      options: { command: 'prisma migrate dev', cwd },
      dependsOn: ['generate'],
    },
    'migrate:check': {
      options: { cwd },
      cache: true,
      inputs: [
        '{projectRoot}/**/*.prisma',
        '{projectRoot}/prisma.config.ts',
        '{projectRoot}/migrations/**/*',
        { externalDependencies: ['prisma'] },
      ],
    },
    'migrate:create': { options: { cwd } },
    deploy: { options: { command: 'prisma migrate deploy', cwd } },
    reset: { options: { command: 'prisma migrate reset', cwd } },
    pull: { options: { command: 'prisma db pull', cwd } },
  });
  // The diff script of this package, from the project root.
  assert.match(
    targets['migrate:check']?.options.command ?? '',
    /^node "\.\.\/.*\/prisma\/scripts\/migrate-diff\.[jt]s" check$/,
  );
  assert.match(
    targets['migrate:create']?.options.command ?? '',
    /^node "\.\.\/.*\/prisma\/scripts\/migrate-diff\.[jt]s" create$/,
  );
  assert.equal(targets['typecheck'], undefined);
  assert.equal(targets['build'], undefined);
});

test('a project with a schema but no prisma.config.ts gets no Prisma targets', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/db/project.json': projectJson('db'),
    'packages/db/prisma.config.ts': prismaConfig,
    'packages/db/schema.prisma': schema('src/prisma'),
    'packages/other/project.json': projectJson('other'),
    'packages/other/schema.prisma': schema('src/prisma'),
  });

  const listed = await probe.nx('show', 'projects', '--withTarget', 'generate');

  assert.equal(listed.exitCode, 0, listed.output);
  assert.equal(listed.stdout.trim(), 'db');
});

test('each output is relative to the file of its generator block, and a block with no output turns the cache off', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/nested/project.json': projectJson('nested'),
    'packages/nested/prisma.config.ts': prismaConfig,
    'packages/nested/prisma/schema.prisma': `${schema('../generated/client')}\ngenerator erd {\n  provider = "prisma-erd-generator"\n  output   = "./erd.svg"\n}\n`,
    'packages/default/project.json': projectJson('default'),
    'packages/default/prisma.config.ts': prismaConfig,
    'packages/default/schema.prisma': schema(),
  });

  const [nested, fallback] = await Promise.all(
    ['nested', 'default'].map(probe.targets),
  );

  assert.deepEqual(nested?.['generate']?.outputs, [
    '{projectRoot}/generated/client',
    '{projectRoot}/prisma/erd.svg',
  ]);
  assert.equal(nested['generate'].cache, true);
  assert.equal(fallback?.['generate']?.cache, false);
  assert.equal(fallback['generate'].outputs, undefined);
});

test('an output in a folder whose name starts with two dots is in the project, and the folder above the project is not (#10282)', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/db/project.json': projectJson('db'),
    'packages/db/prisma.config.ts': prismaConfig,
    'packages/db/schema.prisma': `${schema('..cache/client')}\ngenerator above {\n  provider = "prisma-client"\n  output   = ".."\n}\n`,
  });

  const targets = await probe.targets('db');

  assert.deepEqual(targets['generate']?.outputs, [
    '{projectRoot}/..cache/client',
    '{workspaceRoot}/packages',
  ]);
});

test('with the paths of Node on Windows, which hold backslashes, the diff commands and the outputs hold forward slashes', async (t) => {
  const windows = windowsPlugin(pluginEntry);
  await using probe = await workspace(
    t.signal,
    {
      'packages/db/project.json': projectJson('db'),
      'packages/db/prisma.config.ts': prismaConfig,
      'packages/db/prisma/schema.prisma': `${schema('../src/client')}\ngenerator shared {\n  provider = "prisma-client"\n  output   = "../../shared/client"\n}\n`,
      ...windows.files,
    },
    windows.plugin,
  );

  const targets = await probe.targets('db');

  const script = relative(
    join(probe.path, 'packages/db'),
    join(
      dirname(pluginEntry),
      'scripts',
      `migrate-diff${extname(pluginEntry)}`,
    ),
  );
  assert.deepEqual(
    ['migrate:check', 'migrate:create'].map(
      (name) => targets[name]?.options.command,
    ),
    [`node "${script}" check`, `node "${script}" create`],
  );
  assert.deepEqual(targets['generate']?.outputs, [
    '{projectRoot}/src/client',
    '{workspaceRoot}/packages/shared/client',
  ]);
});

test('generate replays from the cache, restores its output, and runs again when a model file changes', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/db/project.json': projectJson('db'),
    'packages/db/prisma.config.ts': prismaConfig,
    'packages/db/schema.prisma': schema('src/prisma'),
    'packages/db/models/user.prisma': model,
  });

  const first = await probe.nx('run', 'db:generate');
  await rm(join(probe.path, 'packages/db/src/prisma'), { recursive: true });
  const replayed = await probe.nx('run', 'db:generate');
  const restored = await probe.read('packages/db/src/prisma/client.ts');
  await probe.write(
    'packages/db/models/post.prisma',
    'model Post {\n  id Int @id\n}\n',
  );
  const changed = await probe.nx('run', 'db:generate');

  assert.equal(first.exitCode, 0, first.output);
  assert.equal(replayed.exitCode, 0, replayed.output);
  assert.match(replayed.output, /Cache: +1\/1 hit/);
  assert.equal(restored, 'client\n');
  assert.equal(changed.exitCode, 0, changed.output);
  assert.equal(
    await probe.read('prisma.log'),
    'prisma generate\nprisma generate\n',
  );
});

test('migrate runs generate first, in the project root', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/db/project.json': projectJson('db'),
    'packages/db/prisma.config.ts': prismaConfig,
    'packages/db/schema.prisma': schema('src/prisma'),
  });

  const run = await probe.nx('run', 'db:migrate', '--', '--name', 'init');

  assert.equal(run.exitCode, 0, run.output);
  assert.equal(
    await probe.read('prisma.log'),
    'prisma generate\nprisma migrate dev --name init\n',
  );
  assert.equal(
    await probe.read('packages/db/src/prisma/client.ts'),
    'client\n',
  );
});

test('a .env.schema in the project root runs the targets that connect to the database through Varlock, and one of another folder does not', async (t) => {
  await using probe = await workspace(t.signal, {
    '.env.schema': envSchema,
    'packages/db/project.json': projectJson('db'),
    'packages/db/prisma.config.ts': prismaConfig,
    'packages/db/schema.prisma': schema('src/prisma'),
    'packages/db/.env.schema': envSchema,
    'packages/other/project.json': projectJson('other'),
    'packages/other/prisma.config.ts': prismaConfig,
    'packages/other/schema.prisma': schema('src/prisma'),
    'packages/other/src/.env.schema': envSchema,
  });

  const [db, other] = await Promise.all(['db', 'other'].map(probe.targets));

  const commands = (targets: Record<string, Target> | undefined) =>
    Object.fromEntries(
      ['generate', 'migrate', 'deploy', 'reset', 'pull'].map((name) => [
        name,
        targets?.[name]?.options.command,
      ]),
    );
  assert.deepEqual(commands(db), {
    generate: 'prisma generate',
    migrate: 'varlock run -- prisma migrate dev',
    deploy: 'varlock run -- prisma migrate deploy',
    reset: 'varlock run -- prisma migrate reset',
    pull: 'varlock run -- prisma db pull',
  });
  assert.deepEqual(commands(other), {
    generate: 'prisma generate',
    migrate: 'prisma migrate dev',
    deploy: 'prisma migrate deploy',
    reset: 'prisma migrate reset',
    pull: 'prisma db pull',
  });
  assert.match(db?.['migrate:check']?.options.command ?? '', /^node "/);
  assert.match(db?.['migrate:create']?.options.command ?? '', /^node "/);
});

test('deploy gives Prisma the CONNECTION_STRING that the .env.schema resolves', async (t) => {
  await using probe = await workspace(
    t.signal,
    {
      // Nx loads the .env of the root for each task.
      '.env': 'VARLOCK_TELEMETRY_DISABLED=1\n',
      'packages/db/project.json': projectJson('db'),
      'packages/db/prisma.config.ts': prismaConfig,
      'packages/db/schema.prisma': schema('src/prisma'),
      'packages/db/.env.schema': envSchema,
    },
    pluginEntry,
    ['varlock'],
  );

  const run = await probe.nx('run', 'db:deploy');

  assert.equal(run.exitCode, 0, run.output);
  assert.equal(
    await probe.read('prisma.log'),
    'prisma migrate deploy\nCONNECTION_STRING=postgres://from-schema\n',
  );
});

test('migrate:check of a SQLite schema diffs with no shadow database URL, so Prisma replays the migrations in memory', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/db/project.json': projectJson('db'),
    'packages/db/prisma.config.ts': prismaConfig,
    'packages/db/schema.prisma': schema('src/prisma').replace(
      'postgresql',
      'sqlite',
    ),
    'packages/db/models/user.prisma': model,
  });

  const run = await probe.nx('run', 'db:migrate:check');

  assert.equal(run.exitCode, 0, run.output);
  assert.equal(
    await probe.read('prisma.log'),
    'prisma migrate diff --from-migrations migrations --to-schema . --exit-code\nSHADOW_CONNECTION_STRING=unset\n',
  );
});

test('migrate:create of a SQLite schema writes the migration with no shadow database URL', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/db/project.json': projectJson('db'),
    'packages/db/prisma.config.ts': prismaConfig,
    'packages/db/schema.prisma': schema('src/prisma').replace(
      'postgresql',
      'sqlite',
    ),
  });

  const run = await probe.nx('run', 'db:migrate:create', '--name', 'init');

  assert.equal(run.exitCode, 0, run.output);
  assert.match(
    await probe.read('prisma.log'),
    /^prisma migrate diff --from-migrations migrations --to-schema \. --script --output migrations\/\d{14}_init\/migration\.sql\nSHADOW_CONNECTION_STRING=unset\n$/,
  );
});

test('migrate:check of a schema whose provider has no shadow database here stops before Prisma and names the provider', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/db/project.json': projectJson('db'),
    'packages/db/prisma.config.ts': prismaConfig,
    'packages/db/schema.prisma': schema('src/prisma').replace(
      'postgresql',
      'mysql',
    ),
  });

  const run = await probe.nx('run', 'db:migrate:check');

  assert.notEqual(run.exitCode, 0, run.output);
  assert.match(run.output, /provider "mysql"/);
  await assert.rejects(probe.read('prisma.log'), { code: 'ENOENT' });
});
