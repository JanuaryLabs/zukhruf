import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { TemporaryFiles } from '@zukhruf/fs';
import { preCommit } from '@zukhruf/git-hooks/testing';
import { test } from '@zukhruf/parameterized-test';
import { Command, ExitError } from '@zukhruf/process';

import { MigrationsTable } from './migrations-table-step.ts';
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
        { version: '0.1.0', description: name, implementation: `./${name}` },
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
    '| Migration | Version | Brings |',
    '| --- | --- | --- |',
    ...names.map((name) => `| \`${name}\` | 0.1.0 | ${name} |`),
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
      await git(workspace.path, 'init', '-q');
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
  await git(workspace.path, 'init', '-q');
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
