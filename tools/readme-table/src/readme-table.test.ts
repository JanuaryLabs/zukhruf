import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { TemporaryFiles } from '@zukhruf/fs';
import { preCommit } from '@zukhruf/git-hooks/testing';
import { test } from '@zukhruf/parameterized-test';
import { Command, ExitError } from '@zukhruf/process';

import { MigrationsTable } from './migrations-table-step.ts';
import {
  type ReleasedMigrations,
  migrationVersionsDrift,
  versionsDrift,
} from './migrations-table.ts';
import { PackageGroup } from './package-group-step.ts';
import { ReadmeTable } from './readme-table-step.ts';

// A lockfile with no dependency, and a node_modules installed from it, so the
// snapshot of the staged commit links the repo's own packages and installs
// nothing. .gitignore keeps node_modules out of the commit.
const emptyInstall = {
  '.gitignore': 'node_modules\n',
  'package-lock.json': JSON.stringify({
    name: 'probe',
    lockfileVersion: 3,
    requires: true,
    packages: { '': { name: 'probe' } },
  }),
  'node_modules/.package-lock.json': JSON.stringify({
    name: 'probe',
    lockfileVersion: 3,
    requires: true,
    packages: {},
  }),
};

const readme = `# workspace

<!-- packages-table:start -->

<!-- packages-table:end -->
`;

function run(script: 'check.ts' | 'generate.ts', workspace: string) {
  return new Command(
    process.execPath,
    ['--no-warnings', fileURLToPath(new URL(script, import.meta.url))],
    { env: process.env, clock: globalThis, cwd: workspace },
  ).run();
}

async function git(workspace: string, ...args: string[]) {
  const ran = await new Command('git', args, {
    env: process.env,
    clock: globalThis,
    cwd: workspace,
  }).run();
  if (ran.exitCode !== 0) throw new ExitError(`git ${args.join(' ')}`, ran);
}

// A repo whose tag release/0.8.854 has `released` as its migrations.json. The
// working tree keeps the files of the test, and none of them is staged.
async function initWithRelease(
  workspace: string,
  released: ReleasedMigrations,
) {
  const path = join(workspace, 'packages/nx/migrations.json');
  const checked = await readFile(path, 'utf8');
  await git(workspace, 'init', '-q');
  await writeFile(path, JSON.stringify(released));
  await git(workspace, 'add', 'packages/nx/migrations.json');
  await git(
    workspace,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-q',
    '--no-gpg-sign',
    '-m',
    'release',
  );
  await git(workspace, 'tag', '--no-sign', 'release/0.8.854');
  await writeFile(path, checked);
}

test('a staged package with no row fails the check, and says how to fix it', async () => {
  // Arrange
  await using workspace = await new TemporaryFiles().directory(
    'readme-table-',
    {
      files: {
        'package.json': JSON.stringify({
          workspaces: ['packages/*', 'apps/*'],
        }),
        'packages/queue/package.json': JSON.stringify({
          name: '@x/queue',
          description: 'Jobs that wait their turn.',
        }),
        'README.md': readme,
        ...emptyInstall,
      },
    },
  );
  await git(workspace.path, 'init', '-q');
  await git(workspace.path, 'add', '.');

  // Act
  const { exitCode, stderr } = await run('check.ts', workspace.path);

  // Assert
  assert.equal(exitCode, 1);
  assert.match(stderr, /npx nx run readme-table:generate/);
});

test('generate writes one row for each staged package, sorted by name, from its description, and the check then passes', async () => {
  // Arrange
  await using workspace = await new TemporaryFiles().directory(
    'readme-table-',
    {
      files: {
        'package.json': JSON.stringify({
          workspaces: ['packages/*', 'packages/sqlite/*', 'apps/*'],
        }),
        'packages/queue/package.json': JSON.stringify({
          name: '@x/queue',
          description: 'Jobs that wait their turn.',
        }),
        'packages/sqlite/open/package.json': JSON.stringify({
          name: '@x/open',
          description: 'One open for each connection.',
          private: true,
        }),
        'apps/site/package.json': JSON.stringify({
          name: '@x/site',
          description: 'The web site.',
        }),
        'README.md': readme,
        ...emptyInstall,
      },
    },
  );
  await git(workspace.path, 'init', '-q');
  await git(workspace.path, 'add', '.');

  // Act
  const generate = await run('generate.ts', workspace.path);
  await git(workspace.path, 'add', 'README.md');
  const check = await run('check.ts', workspace.path);

  // Assert
  assert.equal(generate.exitCode, 0, generate.stderr);
  assert.equal(check.exitCode, 0, check.stderr);
  const rows = (await readFile(join(workspace.path, 'README.md'), 'utf8'))
    .split('\n')
    .filter((line) => line.startsWith('| ['))
    .map((line) => line.replaceAll(/\s+/g, ' '));
  assert.deepStrictEqual(rows, [
    '| [`@x/open`](./packages/sqlite/open) | One open for each connection. Private: reached through a workspace path. |',
    '| [`@x/queue`](./packages/queue) | Jobs that wait their turn. |',
  ]);
});

test('a package that is on disk but not staged gets no row', async () => {
  // Arrange
  await using workspace = await new TemporaryFiles().directory(
    'readme-table-',
    {
      files: {
        'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
        'packages/queue/package.json': JSON.stringify({
          name: '@x/queue',
          description: 'Jobs that wait their turn.',
        }),
        'README.md': readme,
        ...emptyInstall,
      },
    },
  );
  await git(workspace.path, 'init', '-q');
  await git(workspace.path, 'add', '.');
  await mkdir(join(workspace.path, 'packages/draft'), { recursive: true });
  await writeFile(
    join(workspace.path, 'packages/draft/package.json'),
    JSON.stringify({
      name: '@x/draft',
      description: 'Another session is still writing this one.',
    }),
  );

  // Act
  const { exitCode, stderr } = await run('generate.ts', workspace.path);

  // Assert
  assert.equal(exitCode, 0, stderr);
  const generated = await readFile(join(workspace.path, 'README.md'), 'utf8');
  assert.match(generated, /@x\/queue/);
  assert.doesNotMatch(generated, /@x\/draft/);
});

test('a staged package.json with no description stops generate, and names the file', async () => {
  // Arrange
  await using workspace = await new TemporaryFiles().directory(
    'readme-table-',
    {
      files: {
        'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
        'packages/queue/package.json': JSON.stringify({ name: '@x/queue' }),
        'README.md': readme,
        ...emptyInstall,
      },
    },
  );
  await git(workspace.path, 'init', '-q');
  await git(workspace.path, 'add', '.');

  // Act
  const { exitCode, stderr } = await run('generate.ts', workspace.path);

  // Assert
  assert.notEqual(exitCode, 0);
  assert.match(
    stderr,
    /packages\/queue\/package\.json needs a name and a description/,
  );
});

test('the pre-commit step skips a commit that stages no package.json and no README', async () => {
  // Arrange
  await using workspace = await new TemporaryFiles().directory(
    'readme-table-',
    {
      files: {
        'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
        'README.md': readme,
        'notes.txt': 'Not a package.',
        ...emptyInstall,
      },
    },
  );
  await git(workspace.path, 'init', '-q');
  await git(workspace.path, 'add', 'notes.txt');

  // Act
  const [outcome] = await preCommit(
    { root: workspace.path, environment: process.env },
    [new ReadmeTable()],
  );
  assert.ok(outcome);

  // Assert
  assert.equal(outcome.kind, 'skip');
});

test('the pre-commit step fails a commit whose staged README has no row for a staged package', async () => {
  // Arrange
  await using workspace = await new TemporaryFiles().directory(
    'readme-table-',
    {
      files: {
        'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
        'packages/queue/package.json': JSON.stringify({
          name: '@x/queue',
          description: 'Jobs that wait their turn.',
        }),
        'README.md': readme,
        ...emptyInstall,
      },
    },
  );
  await git(workspace.path, 'init', '-q');
  await git(workspace.path, 'add', '.');

  // Act
  const [outcome] = await preCommit(
    { root: workspace.path, environment: process.env },
    [new ReadmeTable()],
  );
  assert.ok(outcome);

  // Assert
  assert.equal(outcome.kind, 'fail');
  assert.match(outcome.message, /npx nx run readme-table:generate/);
});

test('the pre-commit step passes a commit whose staged README holds the generated table', async () => {
  // Arrange
  await using workspace = await new TemporaryFiles().directory(
    'readme-table-',
    {
      files: {
        'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
        'packages/queue/package.json': JSON.stringify({
          name: '@x/queue',
          description: 'Jobs that wait their turn.',
        }),
        'README.md': readme,
        ...emptyInstall,
      },
    },
  );
  await git(workspace.path, 'init', '-q');
  await git(workspace.path, 'add', '.');
  assert.equal((await run('generate.ts', workspace.path)).exitCode, 0);
  await git(workspace.path, 'add', 'README.md');

  // Act
  const [outcome] = await preCommit(
    { root: workspace.path, environment: process.env },
    [new ReadmeTable()],
  );
  assert.ok(outcome);

  // Assert
  assert.equal(outcome.kind, 'pass');
});

// A workspace whose Nx plugin moves @x/queue with it.
const pluginWorkspace = {
  'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
  'packages/nx/package.json': JSON.stringify({
    name: '@x/nx',
    description: 'The Nx plugin.',
    'nx-migrations': {
      migrations: './migrations.json',
      packageGroup: ['@x/queue'],
    },
  }),
  'packages/queue/package.json': JSON.stringify({
    name: '@x/queue',
    description: 'Jobs that wait their turn.',
  }),
};

test('the package-group step fails a commit that stages a package that is not private and that the group of the Nx plugin does not name, and names it', async () => {
  // Arrange
  await using workspace = await new TemporaryFiles().directory(
    'readme-table-',
    {
      files: {
        ...pluginWorkspace,
        'packages/rpc/package.json': JSON.stringify({
          name: '@x/rpc',
          description: 'Calls across a process.',
        }),
      },
    },
  );
  await git(workspace.path, 'init', '-q');
  await git(workspace.path, 'add', '.');

  // Act
  const [outcome] = await preCommit(
    { root: workspace.path, environment: process.env },
    [new PackageGroup()],
  );
  assert.ok(outcome);

  // Assert
  assert.equal(outcome.kind, 'fail');
  assert.match(outcome.message, /packages\/nx\/package\.json/);
  assert.match(outcome.message, /Add: @x\/rpc$/m);
});

test('the package-group step passes a commit that stages a private package that the group does not name', async () => {
  // Arrange
  await using workspace = await new TemporaryFiles().directory(
    'readme-table-',
    {
      files: {
        ...pluginWorkspace,
        'packages/fixtures/package.json': JSON.stringify({
          name: '@x/fixtures',
          description: 'Test data.',
          private: true,
        }),
      },
    },
  );
  await git(workspace.path, 'init', '-q');
  await git(workspace.path, 'add', '.');

  // Act
  const [outcome] = await preCommit(
    { root: workspace.path, environment: process.env },
    [new PackageGroup()],
  );
  assert.ok(outcome);

  // Assert
  assert.equal(outcome.kind, 'pass');
});

test('the package-group step fails a commit that removes a package that the group still names, and names it', async () => {
  // Arrange
  await using workspace = await new TemporaryFiles().directory(
    'readme-table-',
    { files: pluginWorkspace },
  );
  await git(workspace.path, 'init', '-q');
  await git(workspace.path, 'add', '.');
  await git(
    workspace.path,
    '-c',
    'user.name=probe',
    '-c',
    'user.email=probe@localhost',
    'commit',
    '-q',
    '--no-verify',
    '-m',
    'packages',
  );
  await git(workspace.path, 'rm', '-q', 'packages/queue/package.json');

  // Act
  const [outcome] = await preCommit(
    { root: workspace.path, environment: process.env },
    [new PackageGroup()],
  );
  assert.ok(outcome);

  // Assert
  assert.equal(outcome.kind, 'fail');
  assert.match(outcome.message, /Remove.*: @x\/queue$/m);
});

test('the package-group step skips a commit that stages no package.json', async () => {
  // Arrange
  await using workspace = await new TemporaryFiles().directory(
    'readme-table-',
    { files: { ...pluginWorkspace, 'notes.txt': 'Not a package.' } },
  );
  await git(workspace.path, 'init', '-q');
  await git(workspace.path, 'add', 'notes.txt');

  // Act
  const [outcome] = await preCommit(
    { root: workspace.path, environment: process.env },
    [new PackageGroup()],
  );
  assert.ok(outcome);

  // Assert
  assert.equal(outcome.kind, 'skip');
});

test('the check fails an index whose Nx plugin group does not name a package that is not private, and names it', async () => {
  // Arrange
  await using workspace = await new TemporaryFiles().directory(
    'readme-table-',
    {
      files: {
        ...pluginWorkspace,
        'packages/rpc/package.json': JSON.stringify({
          name: '@x/rpc',
          description: 'Calls across a process.',
        }),
        'README.md': readme,
        ...emptyInstall,
      },
    },
  );
  await git(workspace.path, 'init', '-q');
  await git(workspace.path, 'add', '.');
  assert.equal((await run('generate.ts', workspace.path)).exitCode, 0);
  await git(workspace.path, 'add', 'README.md');

  // Act
  const { exitCode, stderr } = await run('check.ts', workspace.path);

  // Assert
  assert.equal(exitCode, 1);
  assert.match(stderr, /Add: @x\/rpc$/m);
  assert.doesNotMatch(stderr, /readme-table:generate/);
});

// The Nx plugin's migrations and the README table that lists them, one row
// each, as packages/nx/README.md has it.
function nxMigrations(names: readonly string[]): string {
  return JSON.stringify({
    generators: Object.fromEntries(
      names.map((name) => [
        name,
        { description: name, implementation: `./${name}` },
      ]),
    ),
  });
}

function nxReadme(names: readonly string[]): string {
  return [
    '# @x/nx',
    '',
    '## migrations',
    '',
    '| Migration | Brings |',
    '| --- | --- |',
    ...names.map((name) => `| \`${name}\` | ${name} |`),
    '',
    '## release',
    '',
    '| `release.json` | not a migration |',
    '',
  ].join('\n');
}

void test.each(
  [
    {
      name: 'fails a commit whose migrations.json has a migration that the README table has no row for, and names it',
      migrations: ['add-local-postgres', 'add-nx-remote-cache'],
      rows: ['add-local-postgres'],
      expected: {
        kind: 'fail',
        message:
          /^packages\/nx\/migrations\.json has `add-nx-remote-cache`, but the packages\/nx\/README\.md migrations table has no row for it\.$/m,
      },
    },
    {
      name: 'fails a commit whose README table has a row for a migration that migrations.json does not have, and names it',
      migrations: ['add-local-postgres'],
      rows: ['add-local-postgres', 'add-portless-proxy-env'],
      expected: {
        kind: 'fail',
        message:
          /^The packages\/nx\/README\.md migrations table has a row for `add-portless-proxy-env`, but packages\/nx\/migrations\.json has no such migration\.$/m,
      },
    },
    {
      name: 'passes a commit whose README table has one row for each migration and no other',
      migrations: ['add-local-postgres', 'add-nx-remote-cache'],
      rows: ['add-nx-remote-cache', 'add-local-postgres'],
      expected: { kind: 'pass' },
    },
  ] as const,
  (row) =>
    test(`the migrations-table step ${row.name}`, async () => {
      // Arrange
      await using workspace = await new TemporaryFiles().directory(
        'readme-table-',
        {
          files: {
            'packages/nx/migrations.json': nxMigrations(row.migrations),
            'packages/nx/README.md': nxReadme(row.rows),
          },
        },
      );
      await initWithRelease(workspace.path, {
        generators: {},
        packageJsonUpdates: {},
      });
      await git(workspace.path, 'add', '.');

      // Act
      const [outcome] = await preCommit(
        { root: workspace.path, environment: process.env },
        [new MigrationsTable()],
      );
      assert.ok(outcome);

      // Assert
      assert.equal(outcome.kind, row.expected.kind);
      if (row.expected.kind === 'fail') {
        assert.match(outcome.message, row.expected.message);
        assert.doesNotMatch(outcome.message, /add-local-postgres/);
      }
    }),
);

const released = {
  generators: {
    'add-local-postgres': { version: '0.8.40' },
    'allow-host-of-auth-server': { version: '0.8.854' },
  },
  packageJsonUpdates: {
    '0.8.674': { version: '0.8.674' },
    '0.8.818': { version: '0.8.818' },
  },
};

void test.each(
  [
    {
      name: 'a new migration and a new package update with no version pass',
      generators: { ...released.generators, 'rename-queue': {} },
      packageJsonUpdates: { ...released.packageJsonUpdates, 'hono-5-0-7': {} },
      expected: undefined,
    },
    {
      name: 'a released migration that lost its version fails',
      generators: { ...released.generators, 'add-local-postgres': {} },
      packageJsonUpdates: released.packageJsonUpdates,
      expected:
        'packages/nx/migrations.json has the released `add-local-postgres` with no version: put the version 0.8.40 back.',
    },
    {
      name: 'a released migration whose version was raised fails',
      generators: {
        ...released.generators,
        'add-local-postgres': { version: '0.8.855' },
      },
      packageJsonUpdates: released.packageJsonUpdates,
      expected:
        'packages/nx/migrations.json has the released `add-local-postgres` with the version 0.8.855: put the version 0.8.40 back.',
    },
    {
      name: 'a released migration whose version was lowered fails',
      generators: {
        ...released.generators,
        'allow-host-of-auth-server': { version: '0.8.700' },
      },
      packageJsonUpdates: released.packageJsonUpdates,
      expected:
        'packages/nx/migrations.json has the released `allow-host-of-auth-server` with the version 0.8.700: put the version 0.8.854 back.',
    },
    {
      name: 'a released migration that is gone fails',
      generators: {
        'allow-host-of-auth-server': { version: '0.8.854' },
      },
      packageJsonUpdates: released.packageJsonUpdates,
      expected:
        'packages/nx/migrations.json has no `add-local-postgres` in `generators`, which is released: put the entry back, with the version 0.8.40.',
    },
    {
      name: 'a migrations.json with no package update left fails with each released one',
      generators: released.generators,
      packageJsonUpdates: undefined,
      expected: [
        'packages/nx/migrations.json has no `0.8.674` in `packageJsonUpdates`, which is released: put the entry back, with the version 0.8.674.',
        'packages/nx/migrations.json has no `0.8.818` in `packageJsonUpdates`, which is released: put the entry back, with the version 0.8.818.',
      ].join('\n'),
    },
    {
      name: 'a new migration with a version at the end fails',
      generators: {
        ...released.generators,
        'rename-queue': { version: '0.8.855' },
      },
      packageJsonUpdates: released.packageJsonUpdates,
      expected:
        'packages/nx/migrations.json has `rename-queue` with the version 0.8.855: remove `version`: the release writes it.',
    },
    {
      name: 'a new migration before the last released one, with a version that is not above it, fails',
      generators: {
        'rename-queue': { version: '0.8.854' },
        ...released.generators,
      },
      packageJsonUpdates: released.packageJsonUpdates,
      expected:
        'packages/nx/migrations.json has `rename-queue` with the version 0.8.854: remove `version`: the release writes it.',
    },
    {
      name: 'a new package update with a version fails',
      generators: released.generators,
      packageJsonUpdates: {
        ...released.packageJsonUpdates,
        'hono-5-0-7': { version: '0.8.855' },
      },
      expected:
        'packages/nx/migrations.json has `hono-5-0-7` with the version 0.8.855: remove `version`: the release writes it.',
    },
  ],
  ({ name, generators, packageJsonUpdates, expected }) =>
    test(name, () => {
      const source = JSON.stringify({ generators, packageJsonUpdates });

      const drift = versionsDrift(source, released);

      assert.equal(drift, expected);
    }),
);

const repository = join(import.meta.dirname, '..', '..', '..');

test('the migrations.json of this repo keeps each version of the tag release/0.8.854 and has no other', async () => {
  const files = {
    read: (path: string) => readFile(join(repository, path), 'utf8'),
  };

  const drift = await migrationVersionsDrift(files, repository);

  assert.equal(drift, undefined);
});

test('the versions are compared with those of the tag release/0.8.854 of this repo', async () => {
  const files = {
    read: async (path: string) =>
      (await readFile(join(repository, path), 'utf8')).replace(
        /("add-migrate-check": \{\s*"version": )"0\.8\.44"/,
        '$1"0.8.45"',
      ),
  };

  const drift = await migrationVersionsDrift(files, repository);

  assert.equal(
    drift,
    'packages/nx/migrations.json has the released `add-migrate-check` with the version 0.8.45: put the version 0.8.44 back.',
  );
});

test('the migrations-table step fails a commit that changes a released version, and asks for it back', async () => {
  // Arrange
  const generators = {
    ...released.generators,
    'add-local-postgres': { version: '0.8.855' },
  };
  await using workspace = await new TemporaryFiles().directory(
    'readme-table-',
    {
      files: {
        'packages/nx/migrations.json': JSON.stringify({
          ...released,
          generators,
        }),
        'packages/nx/README.md': nxReadme(Object.keys(generators)),
      },
    },
  );
  await initWithRelease(workspace.path, released);
  await git(workspace.path, 'add', '.');

  // Act
  const [outcome] = await preCommit(
    { root: workspace.path, environment: process.env },
    [new MigrationsTable()],
  );

  // Assert
  assert.deepEqual(outcome, {
    kind: 'fail',
    message:
      'packages/nx/migrations.json has the released `add-local-postgres` with the version 0.8.855: put the version 0.8.40 back.',
  });
});

test('the migrations-table step fails in a checkout with no release tag, and says to fetch the tags', async () => {
  // Arrange
  await using workspace = await new TemporaryFiles().directory(
    'readme-table-',
    {
      files: {
        'packages/nx/migrations.json': JSON.stringify(released),
        'packages/nx/README.md': nxReadme(Object.keys(released.generators)),
      },
    },
  );
  await git(workspace.path, 'init', '-q');
  await git(workspace.path, 'add', '.');

  // Act
  const [outcome] = await preCommit(
    { root: workspace.path, environment: process.env },
    [new MigrationsTable()],
  );

  // Assert
  assert.deepEqual(outcome, {
    kind: 'fail',
    message:
      'The versions of packages/nx/migrations.json are checked against the tag release/0.8.854, which this checkout does not have: run `git fetch --tags`.',
  });
});

test('the migrations-table step skips a commit that stages neither migrations.json nor the README of the Nx plugin', async () => {
  // Arrange
  await using workspace = await new TemporaryFiles().directory(
    'readme-table-',
    {
      files: {
        'packages/nx/migrations.json': nxMigrations(['add-nx-remote-cache']),
        'packages/nx/README.md': nxReadme([]),
        'notes.txt': 'Not a migration.',
      },
    },
  );
  await git(workspace.path, 'init', '-q');
  await git(workspace.path, 'add', 'notes.txt');

  // Act
  const [outcome] = await preCommit(
    { root: workspace.path, environment: process.env },
    [new MigrationsTable()],
  );
  assert.ok(outcome);

  // Assert
  assert.equal(outcome.kind, 'skip');
});

test('the check fails an index whose Nx plugin has a migration that the README table has no row for, and names it', async () => {
  // Arrange
  await using workspace = await new TemporaryFiles().directory(
    'readme-table-',
    {
      files: {
        'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
        'packages/nx/package.json': JSON.stringify({
          name: '@x/nx',
          description: 'The Nx plugin.',
        }),
        'packages/nx/migrations.json': nxMigrations(['add-nx-remote-cache']),
        'packages/nx/README.md': nxReadme([]),
        'README.md': readme,
        ...emptyInstall,
      },
    },
  );
  await initWithRelease(workspace.path, {
    generators: {},
    packageJsonUpdates: {},
  });
  await git(workspace.path, 'add', '.');
  assert.equal((await run('generate.ts', workspace.path)).exitCode, 0);
  await git(workspace.path, 'add', 'README.md');

  // Act
  const { exitCode, stderr } = await run('check.ts', workspace.path);

  // Assert
  assert.equal(exitCode, 1);
  assert.match(stderr, /has `add-nx-remote-cache`, but/);
  assert.doesNotMatch(stderr, /readme-table:generate/);
});

test('the check fails an index whose Nx plugin has a new migration with a version, and names it', async () => {
  // Arrange
  const generators = {
    ...released.generators,
    'rename-queue': { version: '0.8.855' },
  };
  await using workspace = await new TemporaryFiles().directory(
    'readme-table-',
    {
      files: {
        'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
        'packages/nx/package.json': JSON.stringify({
          name: '@x/nx',
          description: 'The Nx plugin.',
        }),
        'packages/nx/migrations.json': JSON.stringify({
          ...released,
          generators,
        }),
        'packages/nx/README.md': nxReadme(Object.keys(generators)),
        'README.md': readme,
        ...emptyInstall,
      },
    },
  );
  await initWithRelease(workspace.path, released);
  await git(workspace.path, 'add', '.');
  assert.equal((await run('generate.ts', workspace.path)).exitCode, 0);
  await git(workspace.path, 'add', 'README.md');

  // Act
  const { exitCode, stderr } = await run('check.ts', workspace.path);

  // Assert
  assert.equal(exitCode, 1);
  assert.equal(
    stderr.trim(),
    'packages/nx/migrations.json has `rename-queue` with the version 0.8.855: remove `version`: the release writes it.',
  );
});
