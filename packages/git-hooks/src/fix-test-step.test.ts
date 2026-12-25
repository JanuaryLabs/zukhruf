import assert from 'node:assert/strict';
import { test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';

import { FixTest } from './fix-test-step.ts';
import { releaseWorkspace } from './testing/release-workspace.ts';

// An Nx workspace of npm with two published packages, @probe/fs and
// @probe/sql, in the release group, each with a source file and its test.
// @probe/sql has no test target when `sqlTests` is false.
function workspace(top: string, { sqlTests }: { sqlTests: boolean }) {
  return releaseWorkspace(top, {
    steps: [new FixTest()],
    release: { projects: ['tag:npm:public'] },
    packages: [{ name: 'fs' }, { name: 'sql', test: sqlTests }],
    files: Object.fromEntries(
      ['fs', 'sql'].flatMap((name) => [
        [`packages/${name}/src/index.ts`, 'export const a = 1;\n'],
        [`packages/${name}/src/index.test.ts`, "import './index.ts';\n"],
      ]),
    ),
  });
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

test('a fix commit that changes a shipped source file whose name starts with two dots and stages no test of its package is stopped, and the hook names that file (#10282)', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path, { sqlTests: true });

  // Act
  const outcomes = await repo.commit('fix(fs): the files are removed', {
    changed: ['packages/fs/src/..draft.ts'],
  });

  // Assert
  assert.deepEqual(outcomes, [
    {
      kind: 'fail',
      message:
        'a fix commit changes shipped source of @probe/fs (src/..draft.ts) but stages no test of @probe/fs. Stage the test that reproduces the bug.',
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
