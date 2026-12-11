import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';

import { repository } from './testing/pre-commit-repository.ts';
import { toolPackages } from './testing/tool-packages.ts';

// An Nx workspace of npm in the repo with three projects: b depends on a, and
// c depends on nothing. a has no test target. The test of b imports @probe/a
// through node_modules and passes only while its value is 1. The test of c
// passes only while c's value is 1. The base commit is made without the hook.
async function workspace(folder: string) {
  const repo = await repository(
    folder,
    `import { AffectedTests, preCommit } from '@zukhruf/git-hooks';
await preCommit([new AffectedTests()]);
`,
  );
  await toolPackages(
    repo.root,
    ['nx', '@nx', 'typescript'],
    ['a', 'b', 'c'].map((name) => ({
      folder: `packages/${name}`,
      name: `@probe/${name}`,
    })),
  );
  await repo.write('.gitignore', 'node_modules\n.nx\n');
  await repo.write(
    'package.json',
    '{ "name": "probe", "private": true, "type": "module", "workspaces": ["packages/*"] }\n',
  );
  await repo.write('nx.json', '{}\n');
  const testOf = (name: string) => ({
    test: {
      executor: 'nx:run-commands',
      options: { command: `node --test packages/${name}/probe.test.mjs` },
    },
  });
  const projects = {
    a: { dependencies: {}, targets: {} },
    b: { dependencies: { '@probe/a': '*' }, targets: testOf('b') },
    c: { dependencies: {}, targets: testOf('c') },
  };
  for (const [name, { dependencies, targets }] of Object.entries(projects)) {
    await mkdir(join(repo.root, `packages/${name}`), { recursive: true });
    await repo.write(
      `packages/${name}/package.json`,
      `${JSON.stringify({ name: `@probe/${name}`, version: '0.0.0', type: 'module', exports: './index.js', dependencies, nx: { targets } })}\n`,
    );
    await repo.write(`packages/${name}/index.js`, 'export const value = 1;\n');
  }
  await repo.write(
    'packages/b/probe.test.mjs',
    `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { value } from '@probe/a';
test('b reads the value of a', () => {
  assert.equal(value, 1);
});
`,
  );
  await repo.write(
    'packages/c/probe.test.mjs',
    `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { value } from '@probe/c';
test('c keeps its value', () => {
  assert.equal(value, 1);
});
`,
  );
  return repo;
}

test('a staged change that breaks the test of a dependent project stops the commit and names the failed task, also when the working tree holds a fix that is not staged', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(folder.path);
  await repo.git('add', '--all');
  await repo.git('commit', '--quiet', '--no-verify', '-m', 'base');
  await repo.write('packages/a/index.js', 'export const value = 2;\n');
  await repo.git('add', 'packages/a/index.js');
  await repo.write('packages/a/index.js', 'export const value = 1;\n');

  // Act
  const result = await repo.commit('change a');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^test\s+1 of 1 tasks failed: @probe\/b:test$/m,
    result.stderr,
  );
  assert.match(
    result.stderr,
    /^ {12}✖ b reads the value of a /m,
    'The hook shows the failing test',
  );
  assert.match(result.stderr, /^✖ commit stopped by the pre-commit hook$/m);
  assert.equal(
    await repo.git('rev-list', '--count', 'HEAD'),
    '1\n',
    'Only the base commit may exist',
  );
});

test('a staged change runs the tests of the projects it affects only: a broken test of an unaffected project does not stop the commit', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(folder.path);
  await repo.write('packages/c/index.js', 'export const value = "BROKEN";\n');
  await repo.git('add', '--all');
  await repo.git('commit', '--quiet', '--no-verify', '-m', 'base, c broken');
  await repo.write('packages/a/notes.md', 'notes\n');
  await repo.git('add', 'packages/a/notes.md');

  // Act
  const result = await repo.commit('add notes to a');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^test\s+ran test on 1 projects, 0 of 1 tasks from cache$/m,
  );
});

test('a staged change that affects no project with a test target skips the step and commits', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(folder.path);
  await repo.write('packages/c/index.js', 'export const value = "BROKEN";\n');
  await repo.git('add', '--all');
  await repo.git('commit', '--quiet', '--no-verify', '-m', 'base, c broken');
  await repo.write('README.md', 'not in a project\n');
  await repo.git('add', 'README.md');

  // Act
  const result = await repo.commit('add a readme');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^test\s+skipped: no affected project has the target test$/m,
  );
});

test('a commit that changes no file skips the step and commits', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(folder.path);
  await repo.git('add', '--all');
  await repo.git('commit', '--quiet', '--no-verify', '-m', 'base');

  // Act
  const result = await repo.commitWith([], 'empty', '--allow-empty');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /^test\s+skipped: the commit changes no file$/m);
});
