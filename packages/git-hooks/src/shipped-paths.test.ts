import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command, ExitError } from '@zukhruf/process';

import type { CommitMsg } from './commit-message.ts';
import { shippedPaths } from './shipped-paths.ts';
import { Step } from './step.ts';
import { commitMsg } from './testing.ts';
import { isolatedEnvironment } from './testing/hooked-repository.ts';
import { toolPackages } from './testing/tool-packages.ts';

// An Nx workspace of npm with two projects that build: @probe/a is in the
// release group, which nx.json takes from the file that it extends, and
// @probe/b, a private package, is not. A build reads each file of its project
// but its tests, its README and its src/testing. The base commit holds each
// file.
async function workspace(top: string) {
  const root = join(top, 'repo');
  const environment = isolatedEnvironment(top);
  const git = async (...args: string[]) => {
    const run = await new Command('git', args, {
      env: environment,
      clock: globalThis,
      cwd: root,
    }).run();
    if (run.exitCode !== 0) throw new ExitError('git', run);
  };
  const write = async (path: string, content: string) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  };
  await mkdir(root);
  await git('init', '--quiet');
  await toolPackages(
    root,
    ['nx', '@nx', 'typescript'],
    ['a', 'b'].map((name) => ({
      folder: `packages/${name}`,
      name: `@probe/${name}`,
    })),
  );
  await write('.gitignore', 'node_modules\n.nx\n');
  await write(
    'package.json',
    '{ "name": "probe", "private": true, "type": "module", "workspaces": ["packages/*"] }\n',
  );
  await write(
    'nx.json',
    `${JSON.stringify({
      extends: './nx-release.json',
      namedInputs: {
        production: [
          '{projectRoot}/**/*',
          '!{projectRoot}/**/*.test.ts',
          '!{projectRoot}/README.md',
          '!{projectRoot}/src/testing/**',
        ],
      },
      targetDefaults: { build: { inputs: ['production'] } },
    })}\n`,
  );
  await write(
    'nx-release.json',
    `${JSON.stringify({ release: { projects: ['tag:npm:public'] } })}\n`,
  );
  // nx tags each package that npm may publish, one without "private": true,
  // with npm:public.
  for (const [name, published] of Object.entries({ a: true, b: false })) {
    await write(
      `packages/${name}/package.json`,
      `${JSON.stringify({
        name: `@probe/${name}`,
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
    await write(`packages/${name}/src/index.ts`, 'export const value = 1;\n');
    await write(`packages/${name}/src/index.test.ts`, "import './index.ts';\n");
    await write(`packages/${name}/README.md`, `# ${name}\n`);
    await write(
      `packages/${name}/src/testing/helper.ts`,
      'export const helper = 1;\n',
    );
  }
  await git('add', '--all');
  await git('commit', '--quiet', '--no-verify', '-m', 'base');
  await write(join('..', 'message'), 'chore: change\n');
  // Runs a commit-msg step on the staged commit and gives what shippedPaths
  // returned there.
  const shipped = async (): Promise<unknown> => {
    class Records extends Step<CommitMsg> {
      readonly name = 'records';
      async run({ commit }: CommitMsg) {
        return this.pass(JSON.stringify((await shippedPaths(commit)) ?? null));
      }
    }
    const outcomes = await commitMsg(
      { root, environment, file: join(top, 'message') },
      [new Records()],
    );
    const [outcome] = outcomes;
    assert.equal(outcome?.kind, 'pass', JSON.stringify(outcomes));
    return JSON.parse(outcome.message);
  };
  return { root, git, write, shipped };
}

test('a staged source file of a project in the release group is shipped, under the name of its project', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path);
  await repo.write('packages/a/src/index.ts', 'export const value = 2;\n');
  await repo.git('add', 'packages/a/src/index.ts');

  // Act
  const shipped = await repo.shipped();

  // Assert
  assert.deepEqual(shipped, {
    releasingTypes: ['feat', 'fix'],
    packages: [
      {
        project: '@probe/a',
        root: 'packages/a',
        packageName: '@probe/a',
        paths: ['packages/a/src/index.ts'],
        sourceRoot: 'packages/a/src',
        tests: null,
      },
    ],
  });
});

test('the test file, the README and a src/testing file of a project in the release group are not shipped, as its build does not read them', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path);
  await repo.write('packages/a/src/index.ts', 'export const value = 2;\n');
  await repo.write('packages/a/src/index.test.ts', "import './index.ts';\n\n");
  await repo.write('packages/a/README.md', '# a, changed\n');
  await repo.write(
    'packages/a/src/testing/helper.ts',
    'export const helper = 2;\n',
  );
  await repo.git('add', 'packages/a');

  // Act
  const shipped = await repo.shipped();

  // Assert
  assert.deepEqual(shipped, {
    releasingTypes: ['feat', 'fix'],
    packages: [
      {
        project: '@probe/a',
        root: 'packages/a',
        packageName: '@probe/a',
        paths: ['packages/a/src/index.ts'],
        sourceRoot: 'packages/a/src',
        tests: null,
      },
    ],
  });
});

test('a staged source file of a project outside the release group is not shipped', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path);
  await repo.write('packages/a/src/index.ts', 'export const value = 2;\n');
  await repo.write('packages/b/src/index.ts', 'export const value = 2;\n');
  await repo.git('add', 'packages/a', 'packages/b');

  // Act
  const shipped = await repo.shipped();

  // Assert
  assert.deepEqual(shipped, {
    releasingTypes: ['feat', 'fix'],
    packages: [
      {
        project: '@probe/a',
        root: 'packages/a',
        packageName: '@probe/a',
        paths: ['packages/a/src/index.ts'],
        sourceRoot: 'packages/a/src',
        tests: null,
      },
    ],
  });
});

test('a deleted source file of a project in the release group is shipped, as deleting it changes the package', async () => {
  // Arrange
  await using top = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(top.path);
  await rm(join(repo.root, 'packages/a/src/index.ts'));
  await repo.git('add', 'packages/a/src/index.ts');

  // Act
  const shipped = await repo.shipped();

  // Assert
  assert.deepEqual(shipped, {
    releasingTypes: ['feat', 'fix'],
    packages: [
      {
        project: '@probe/a',
        root: 'packages/a',
        packageName: '@probe/a',
        paths: ['packages/a/src/index.ts'],
        sourceRoot: 'packages/a/src',
        tests: null,
      },
    ],
  });
});
