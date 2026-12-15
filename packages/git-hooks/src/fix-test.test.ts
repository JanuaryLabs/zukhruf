import assert from 'node:assert/strict';
import { appendFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';

import { FixTest } from './fix-test.ts';
import { commitMsg } from './testing.ts';
import { hookedGit, isolatedEnvironment } from './testing/hooked-repository.ts';
import { toolPackages } from './testing/tool-packages.ts';

// An Nx workspace of npm with two published packages, @probe/fs and
// @probe/sql, in the release group. Each build reads each file of its package
// but its tests; each test target reads each file of its package. @probe/sql
// has no test target when `sqlTests` is false. The base commit holds each
// file.
async function workspace(top: string, { sqlTests }: { sqlTests: boolean }) {
  const root = join(top, 'repo');
  const environment = isolatedEnvironment(top);
  const git = async (...args: string[]) => {
    const run = await hookedGit(args, { cwd: root, env: environment });
    assert.equal(run.code, 0, run.stderr);
  };
  const write = async (path: string, content: string) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  };
  await write('.gitignore', 'node_modules\n.nx\n');
  await git('init', '--quiet');
  await toolPackages(
    root,
    ['nx', '@nx', 'typescript'],
    ['fs', 'sql'].map((name) => ({
      folder: `packages/${name}`,
      name: `@probe/${name}`,
    })),
  );
  await write(
    'package.json',
    '{ "name": "probe", "private": true, "type": "module", "workspaces": ["packages/*"] }\n',
  );
  await write(
    'nx.json',
    `${JSON.stringify({
      release: { projects: ['tag:npm:public'] },
      namedInputs: {
        default: ['{projectRoot}/**/*'],
        production: ['default', '!{projectRoot}/**/*.test.ts'],
      },
      targetDefaults: {
        build: { inputs: ['production'] },
        test: { inputs: ['default'] },
      },
    })}\n`,
  );
  const target = {
    executor: 'nx:run-commands',
    options: { command: 'node --version' },
  };
  for (const [name, tests] of Object.entries({ fs: true, sql: sqlTests })) {
    await write(
      `packages/${name}/package.json`,
      `${JSON.stringify({
        name: `@probe/${name}`,
        version: '0.0.0',
        type: 'module',
        nx: {
          targets: { build: target, ...(tests ? { test: target } : {}) },
        },
      })}\n`,
    );
    await write(`packages/${name}/src/index.ts`, 'export const a = 1;\n');
    await write(`packages/${name}/src/index.test.ts`, "import './index.ts';\n");
  }
  await git('add', '--all');
  await git('commit', '--quiet', '--no-verify', '-m', 'base');
  // Stages a change to each path of `changed`, an added line, which keeps a
  // package.json valid, and the deletion of each path of `deleted`, and runs
  // the step on the staged commit with the message.
  const commit = async (
    message: string,
    {
      changed,
      deleted = [],
    }: { changed: readonly string[]; deleted?: readonly string[] },
  ) => {
    for (const path of changed) await appendFile(join(root, path), '\n');
    for (const path of deleted) await rm(join(root, path));
    await git('add', ...changed, ...deleted);
    await writeFile(join(top, 'message'), `${message}\n`);
    return commitMsg({ root, environment, file: join(top, 'message') }, [
      new FixTest(),
    ]);
  };
  return { commit };
}

test('a fix commit that changes shipped source and stages no test of its package is stopped, and the hook names the package and its source', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path, { sqlTests: true });

  // Act
  const outcomes = await repo.commit('fix(fs): the files are removed', {
    changed: ['packages/fs/src/index.ts'],
  });

  // Assert
  assert.deepEqual(outcomes, [
    {
      kind: 'fail',
      message:
        'a fix commit changes shipped source of @probe/fs (src/index.ts) but stages no test of @probe/fs. Stage the test that reproduces the bug.',
    },
  ]);
});

test('a fix commit that changes shipped source and stages a test of its package passes', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path, { sqlTests: true });

  // Act
  const outcomes = await repo.commit('fix(fs): the files are removed', {
    changed: ['packages/fs/src/index.ts', 'packages/fs/src/index.test.ts'],
  });

  // Assert
  assert.deepEqual(
    outcomes.map(({ kind }) => kind),
    ['pass'],
    JSON.stringify(outcomes),
  );
});

test('a fix commit that changes only the package.json of a package passes, as it changes no source', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path, { sqlTests: true });

  // Act
  const outcomes = await repo.commit('fix(fs): the dependency moves', {
    changed: ['packages/fs/package.json'],
  });

  // Assert
  assert.deepEqual(
    outcomes.map(({ kind }) => kind),
    ['pass'],
    JSON.stringify(outcomes),
  );
});

test('a feat commit that changes shipped source and stages no test passes', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path, { sqlTests: true });

  // Act
  const outcomes = await repo.commit('feat(fs): the files are removed', {
    changed: ['packages/fs/src/index.ts'],
  });

  // Assert
  assert.deepEqual(
    outcomes.map(({ kind }) => kind),
    ['pass'],
    JSON.stringify(outcomes),
  );
});

test('a fix commit that changes source of one package and stages a test of another only is stopped, and the hook names the package without a test', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path, { sqlTests: true });

  // Act
  const outcomes = await repo.commit('fix: the files are removed', {
    changed: ['packages/fs/src/index.ts', 'packages/sql/src/index.test.ts'],
  });

  // Assert
  assert.deepEqual(outcomes, [
    {
      kind: 'fail',
      message:
        'a fix commit changes shipped source of @probe/fs (src/index.ts) but stages no test of @probe/fs. Stage the test that reproduces the bug.',
    },
  ]);
});

test('a fix commit that changes source of two packages and stages no test is stopped with one sentence for each package', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path, { sqlTests: true });

  // Act
  const outcomes = await repo.commit('fix: the files are removed', {
    changed: ['packages/fs/src/index.ts', 'packages/sql/src/index.ts'],
  });

  // Assert
  assert.deepEqual(outcomes, [
    {
      kind: 'fail',
      message:
        'a fix commit changes shipped source of @probe/fs (src/index.ts) but stages no test of @probe/fs. A fix commit changes shipped source of @probe/sql (src/index.ts) but stages no test of @probe/sql. Stage the test that reproduces the bug.',
    },
  ]);
});

test('a fix commit whose only staged test of the package is deleted is stopped, as a deleted test reproduces no bug', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path, { sqlTests: true });

  // Act
  const outcomes = await repo.commit('fix(fs): the files are removed', {
    changed: ['packages/fs/src/index.ts'],
    deleted: ['packages/fs/src/index.test.ts'],
  });

  // Assert
  assert.deepEqual(outcomes, [
    {
      kind: 'fail',
      message:
        'a fix commit changes shipped source of @probe/fs (src/index.ts) but stages no test of @probe/fs. Stage the test that reproduces the bug.',
    },
  ]);
});

test('a fix commit that changes source of a package with no test target passes, and the hook says no test target can test it', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path, { sqlTests: false });

  // Act
  const outcomes = await repo.commit('fix(sql): the rows are read', {
    changed: ['packages/sql/src/index.ts'],
  });

  // Assert
  assert.deepEqual(outcomes, [
    {
      kind: 'pass',
      message: 'no test target can test @probe/sql, so the fix needs no test',
    },
  ]);
});
