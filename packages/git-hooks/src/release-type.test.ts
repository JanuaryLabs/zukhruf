import assert from 'node:assert/strict';
import { test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';

import { ReleaseType } from './release-type.ts';
import { releaseWorkspace } from './testing/release-workspace.ts';

// An Nx workspace of npm with one package, @probe/fs, with release as given.
function workspace(
  top: string,
  { release, published }: { release?: object; published: boolean },
) {
  return releaseWorkspace(top, {
    steps: [new ReleaseType()],
    release,
    packages: [{ name: 'fs', private: !published, test: false }],
    files: {
      'packages/fs/src/temporary-files.ts': 'export const a = 1;\n',
      'packages/fs/src/temporary-files.test.ts':
        "import './temporary-files.ts';\n",
    },
  });
}

// The release config of zukhruf: the defaults of nx, and refactor and perf
// as patch.
const zukhrufRelease = {
  projects: ['tag:npm:public'],
  conventionalCommits: {
    types: { refactor: { semverBump: 'patch' }, perf: { semverBump: 'patch' } },
  },
};

test('a test commit that stages a shipped file is stopped, and the hook names the package, its file and the types that release', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path, {
    release: zukhrufRelease,
    published: true,
  });

  // Act
  const outcomes = await repo.commit('test(fs): the files are removed', {
    changed: ['packages/fs/src/temporary-files.ts'],
  });

  // Assert
  assert.deepEqual(outcomes, [
    {
      kind: 'fail',
      message:
        'this commit changes shipped files of @probe/fs (src/temporary-files.ts), but its type "test" releases nothing, so npm never gets the change. Use feat, fix, perf or refactor, or commit the shipped files on their own.',
    },
  ]);
});

test('a feat commit that stages a shipped file passes', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path, {
    release: zukhrufRelease,
    published: true,
  });

  // Act
  const outcomes = await repo.commit('feat(fs): the files are removed', {
    changed: ['packages/fs/src/temporary-files.ts'],
  });

  // Assert
  assert.deepEqual(
    outcomes.map(({ kind }) => kind),
    ['pass'],
    JSON.stringify(outcomes),
  );
});

test('a breaking test commit that stages a shipped file passes, as nx release makes a major version of a breaking commit of any type', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path, {
    release: zukhrufRelease,
    published: true,
  });

  // Act
  const outcomes = await repo.commit('test(fs)!: the files are removed', {
    changed: ['packages/fs/src/temporary-files.ts'],
  });

  // Assert
  assert.deepEqual(
    outcomes.map(({ kind }) => kind),
    ['pass'],
    JSON.stringify(outcomes),
  );
});

test('a test commit that stages only a test file passes, as the package ships no test', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path, {
    release: zukhrufRelease,
    published: true,
  });

  // Act
  const outcomes = await repo.commit('test(fs): the files are removed', {
    changed: ['packages/fs/src/temporary-files.test.ts'],
  });

  // Assert
  assert.deepEqual(
    outcomes.map(({ kind }) => kind),
    ['pass'],
    JSON.stringify(outcomes),
  );
});

test('a test commit that stages a source file passes in a repo with no release config and no public package, as the repo releases nothing', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path, { published: false });

  // Act
  const outcomes = await repo.commit('test(fs): the files are removed', {
    changed: ['packages/fs/src/temporary-files.ts'],
  });

  // Assert
  assert.deepEqual(
    outcomes.map(({ kind }) => kind),
    ['pass'],
    JSON.stringify(outcomes),
  );
});

test('a refactor commit that stages a shipped file is stopped when the release config keeps the nx default for refactor, and the hook names only feat or fix', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path, {
    release: { projects: ['tag:npm:public'] },
    published: true,
  });

  // Act
  const outcomes = await repo.commit('refactor(fs): the files move', {
    changed: ['packages/fs/src/temporary-files.ts'],
  });

  // Assert
  assert.deepEqual(outcomes, [
    {
      kind: 'fail',
      message:
        'this commit changes shipped files of @probe/fs (src/temporary-files.ts), but its type "refactor" releases nothing, so npm never gets the change. Use feat or fix, or commit the shipped files on their own.',
    },
  ]);
});

test('a refactor commit that stages a shipped file passes when the release config makes a patch of refactor', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path, {
    release: zukhrufRelease,
    published: true,
  });

  // Act
  const outcomes = await repo.commit('refactor(fs): the files move', {
    changed: ['packages/fs/src/temporary-files.ts'],
  });

  // Assert
  assert.deepEqual(
    outcomes.map(({ kind }) => kind),
    ['pass'],
    JSON.stringify(outcomes),
  );
});
