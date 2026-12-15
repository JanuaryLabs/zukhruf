import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';

import { ReleaseType } from './release-type.ts';
import { commitMsg } from './testing.ts';
import { hookedGit, isolatedEnvironment } from './testing/hooked-repository.ts';
import { toolPackages } from './testing/tool-packages.ts';

// An Nx workspace of npm with one package, @probe/fs, whose build reads each
// file of the package but its tests. nx.json holds `release` as given, and
// none when it is undefined. The base commit holds each file.
async function workspace(
  top: string,
  { release, published }: { release?: object; published: boolean },
) {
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
    [{ folder: 'packages/fs', name: '@probe/fs' }],
  );
  await write(
    'package.json',
    '{ "name": "probe", "private": true, "type": "module", "workspaces": ["packages/*"] }\n',
  );
  await write(
    'nx.json',
    `${JSON.stringify({
      ...(release === undefined ? {} : { release }),
      namedInputs: {
        production: ['{projectRoot}/**/*', '!{projectRoot}/**/*.test.ts'],
      },
      targetDefaults: { build: { inputs: ['production'] } },
    })}\n`,
  );
  await write(
    'packages/fs/package.json',
    `${JSON.stringify({
      name: '@probe/fs',
      version: '0.0.0',
      type: 'module',
      private: !published,
      nx: {
        targets: {
          build: {
            executor: 'nx:run-commands',
            options: { command: 'node --version' },
          },
        },
      },
    })}\n`,
  );
  await write('packages/fs/src/temporary-files.ts', 'export const a = 1;\n');
  await write(
    'packages/fs/src/temporary-files.test.ts',
    "import './temporary-files.ts';\n",
  );
  await git('add', '--all');
  await git('commit', '--quiet', '--no-verify', '-m', 'base');
  // Stages a change to each path and runs the step on the staged commit
  // with the message.
  const commit = async (message: string, paths: readonly string[]) => {
    for (const path of paths) await write(path, `// ${message}\n`);
    await git('add', ...paths);
    await writeFile(join(top, 'message'), `${message}\n`);
    return commitMsg({ root, environment, file: join(top, 'message') }, [
      new ReleaseType(),
    ]);
  };
  return { commit };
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
  const outcomes = await repo.commit('test(fs): the files are removed', [
    'packages/fs/src/temporary-files.ts',
  ]);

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
  const outcomes = await repo.commit('feat(fs): the files are removed', [
    'packages/fs/src/temporary-files.ts',
  ]);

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
  const outcomes = await repo.commit('test(fs)!: the files are removed', [
    'packages/fs/src/temporary-files.ts',
  ]);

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
  const outcomes = await repo.commit('test(fs): the files are removed', [
    'packages/fs/src/temporary-files.test.ts',
  ]);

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
  const outcomes = await repo.commit('test(fs): the files are removed', [
    'packages/fs/src/temporary-files.ts',
  ]);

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
  const outcomes = await repo.commit('refactor(fs): the files move', [
    'packages/fs/src/temporary-files.ts',
  ]);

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
  const outcomes = await repo.commit('refactor(fs): the files move', [
    'packages/fs/src/temporary-files.ts',
  ]);

  // Assert
  assert.deepEqual(
    outcomes.map(({ kind }) => kind),
    ['pass'],
    JSON.stringify(outcomes),
  );
});
