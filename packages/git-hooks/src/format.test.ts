import assert from 'node:assert/strict';
import { chmod, mkdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command, ExitError } from '@zukhruf/process';

import { repository } from './testing/pre-commit-repository.ts';
import { toolPackages } from './testing/tool-packages.ts';

// A test repo whose base commit, made without the hook, holds package.json,
// a package-lock.json, .gitignore and the repo's .prettierrc, and whose node_modules links zukhruf's
// Prettier: the format step runs the commit's own Prettier in the snapshot of
// the staged commit.
async function formatRepository(root: string, hook: string) {
  const repo = await repository(root, hook);
  await toolPackages(root, ['prettier']);
  await repo.write('.gitignore', 'node_modules\n');
  await repo.git(
    'add',
    'package.json',
    'package-lock.json',
    '.gitignore',
    '.prettierrc',
  );
  await repo.git('commit', '--quiet', '--no-verify', '-m', 'base');
  return repo;
}

const formatOnly = `import { Format, preCommit } from '@zukhruf/git-hooks';
await preCommit([new Format()]);
`;

test('a commit whose staged files are not formatted is stopped, and the hook lists every one of them, an executable one too, with the command that formats them', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await formatRepository(folder.path, formatOnly);
  await repo.write('a.ts', 'const a=1\n');
  await repo.write('b.ts', 'let b={x:1}\n');
  await chmod(join(repo.root, 'b.ts'), 0o755);
  await repo.git('add', 'a.ts', 'b.ts');

  // Act
  const result = await repo.commit('unformatted');

  // Assert
  assert.notEqual(result.code, 0, 'The hook must stop the commit');
  assert.match(result.stderr, /\ba\.ts\b/, 'The hook must name a.ts');
  assert.match(result.stderr, /\bb\.ts\b/, 'The hook must name b.ts');
  assert.match(
    result.stderr,
    /2 staged files are not formatted:/,
    'The hook must count the files in the plural',
  );
  assert.match(
    result.stderr,
    /Run `npx prettier --write a\.ts b\.ts`, stage them, and commit again\./,
    'The hook must give the command that formats the files',
  );
  assert.equal(
    await repo.git('rev-list', '--all', '--count'),
    '1\n',
    'Only the base commit may exist',
  );
});

test('a commit with one unformatted staged file is stopped, and the hook names that one file in the singular', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await formatRepository(folder.path, formatOnly);
  await repo.write('a.ts', 'const a=1\n');
  await repo.git('add', 'a.ts');

  // Act
  const result = await repo.commit('one unformatted');

  // Assert
  assert.notEqual(result.code, 0, 'The hook must stop the commit');
  assert.match(
    result.stderr,
    /1 staged file is not formatted:\n\s+a\.ts\n/,
    'The hook must count one file in the singular',
  );
  assert.match(
    result.stderr,
    /Run `npx prettier --write a\.ts`, stage it, and commit again\./,
    'The hook must tell the user to stage it',
  );
});

test('a partially staged file is judged by its staged copy: an unformatted staged copy stops the commit even when the working tree is formatted', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await formatRepository(folder.path, formatOnly);
  await repo.write('a.ts', 'const a=1\n');
  await repo.git('add', 'a.ts');
  await repo.write('a.ts', 'const a = 1;\n');

  // Act
  const result = await repo.commit('staged copy unformatted');

  // Assert
  assert.notEqual(result.code, 0, 'The staged copy is unformatted');
  assert.match(result.stderr, /\ba\.ts\b/, 'The hook must name a.ts');
});

test('a partially staged file is judged by its staged copy: a formatted staged copy passes even when unstaged edits are unformatted', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await formatRepository(folder.path, formatOnly);
  await repo.write('a.ts', 'const a = 1;\n');
  await repo.git('add', 'a.ts');
  await repo.write('a.ts', 'const a=1\n');

  // Act
  const result = await repo.commit('staged copy formatted');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.equal(
    await repo.git('show', 'HEAD:a.ts'),
    'const a = 1;\n',
    'The commit must hold the staged copy',
  );
});

test('the hook rewrites no file and stages nothing: unstaged edits stay unstaged, and a stopped commit leaves the index as it was', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await formatRepository(folder.path, formatOnly);
  await repo.write('peer.ts', 'const peer = 1;\n');
  await repo.git('add', 'peer.ts');
  await repo.git('commit', '--quiet', '--no-verify', '-m', 'base');
  await repo.write('peer.ts', 'const peer=2\n');
  await repo.write('mine.ts', 'const mine = 1;\n');
  await repo.git('add', 'mine.ts');

  // Act
  const passed = await repo.commit('formatted');
  await repo.write('bad.ts', 'const bad=1\n');
  await repo.git('add', 'bad.ts');
  const indexBefore = await repo.git('ls-files', '--stage');
  const stopped = await repo.commit('unformatted');

  // Assert
  assert.equal(passed.code, 0, passed.stderr);
  assert.equal(
    await repo.git('show', '--name-only', '--format=', 'HEAD'),
    'mine.ts\n',
    "The commit must hold only the staged file, not the peer's unstaged edit",
  );
  assert.notEqual(stopped.code, 0, 'bad.ts is unformatted');
  assert.equal(
    await repo.git('ls-files', '--stage'),
    indexBefore,
    'A stopped commit must leave the index as it was',
  );
  assert.equal(
    await repo.git('status', '--porcelain', '--', 'peer.ts', 'bad.ts'),
    'A  bad.ts\n M peer.ts\n',
    'bad.ts stays staged unformatted, and peer.ts stays modified and unstaged',
  );
  assert.equal(
    await repo
      .git('diff', '--', 'peer.ts')
      .then((diff) => diff.includes('+const peer=2')),
    true,
    "The hook must not rewrite the peer's working-tree edit",
  );
});

test('a staged file that Prettier cannot parse stops the commit and is listed with its error, and the other staged files are still checked', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await formatRepository(folder.path, formatOnly);
  await repo.write('broken.ts', 'const = ;\n');
  await repo.write('unformatted.ts', 'const a=1\n');
  await repo.git('add', 'broken.ts', 'unformatted.ts');

  // Act
  const result = await repo.commit('broken');

  // Assert
  assert.notEqual(result.code, 0, 'broken.ts cannot be parsed');
  assert.match(
    result.stderr,
    /broken\.ts \(SyntaxError/,
    'The hook must list broken.ts with the error Prettier gave',
  );
  assert.match(
    result.stderr,
    /\bunformatted\.ts\b/,
    'The hook must still check and list the other staged files',
  );
  assert.match(
    result.stderr,
    /Run `npx prettier --write broken\.ts unformatted\.ts`/,
    'The command must name the files, without their errors',
  );
  assert.doesNotMatch(
    result.stderr,
    /\n\s+at /,
    'The hook must not crash with a stack trace',
  );
});

test('files that .prettierignore names and files that Prettier has no parser for do not stop the commit', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await formatRepository(folder.path, formatOnly);
  await repo.write('.prettierignore', 'generated.ts\n');
  await repo.write('generated.ts', 'const g=1\n');
  await repo.write('LICENSE', 'MIT   License\n');
  await repo.write('image.bin', '\u0000\u0001binary');
  await repo.git(
    'add',
    '.prettierignore',
    'generated.ts',
    'LICENSE',
    'image.bin',
  );

  // Act
  const result = await repo.commit('ignored and unknown');

  // Assert
  assert.equal(result.code, 0, result.stderr);
});

test('a staged file larger than 1 MiB is read and checked', async () => {
  // Arrange: each file is over 1 MiB, the size at which the check that came
  // before this hook crashed (67eac27b), in one comment line, which Prettier
  // parses fast; the size is what matters. A read cut at 1 MiB would also
  // make formatted.ts look unformatted.
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await formatRepository(folder.path, formatOnly);
  const comment = `// ${'x'.repeat(1_100_000)}\n`;
  await repo.write('formatted.ts', `${comment}const a = 1;\n`);
  await repo.write('large.ts', `${comment}const a=1\n`);
  await repo.git('add', 'formatted.ts', 'large.ts');

  // Act
  const result = await repo.commit('large');

  // Assert
  assert.notEqual(result.code, 0, 'large.ts ends with an unformatted line');
  assert.match(
    result.stderr,
    /\blarge\.ts\b/,
    'The hook must read and check large.ts',
  );
  assert.doesNotMatch(
    result.stderr,
    /\bformatted\.ts\b/,
    'formatted.ts is formatted',
  );
});

test("the repo's own .prettierrc decides: a file formatted only under Prettier's defaults stops the commit, and a file formatted under the repo's config passes", async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await formatRepository(folder.path, formatOnly);
  await repo.write('single.ts', "const a = 'x';\n");
  await repo.git('add', 'single.ts');

  // Act
  const passed = await repo.commit('single quotes, as the repo asks');
  await repo.write('double.ts', 'const b = "x";\n');
  await repo.git('add', 'double.ts');
  const stopped = await repo.commit("double quotes, Prettier's default");

  // Assert
  assert.equal(passed.code, 0, passed.stderr);
  assert.notEqual(stopped.code, 0, 'The repo asks for single quotes');
  assert.match(
    stopped.stderr,
    /\bdouble\.ts\b/,
    'The hook must name double.ts',
  );
});

test('a commit whose staged files are formatted is made, and the hook says what the step checked', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await formatRepository(folder.path, formatOnly);
  await repo.write('a.ts', 'const a = 1;\n');
  await repo.git('add', 'a.ts');

  // Act
  const result = await repo.commit('formatted');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /^format\s+\S/m,
    "The hook must print the format step's outcome",
  );
  assert.equal(
    await repo.git('rev-list', '--count', 'HEAD'),
    '2\n',
    'The commit must exist',
  );
});

test('a commit that deletes a file is made: a deleted file has no staged copy to check', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await formatRepository(folder.path, formatOnly);
  await repo.write('old.ts', 'const old = 1;\n');
  await repo.git('add', 'old.ts');
  await repo.git('commit', '--quiet', '--no-verify', '-m', 'base');
  await repo.git('rm', '--quiet', 'old.ts');

  // Act
  const result = await repo.commit('delete old.ts');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.equal(
    await repo.git('show', '--name-status', '--format=', 'HEAD'),
    'D\told.ts\n',
    'The commit must delete old.ts',
  );
});

const packageRoot = new URL('..', import.meta.url).pathname;
const zukhrufModules = new URL('../../../node_modules', import.meta.url)
  .pathname;

test('a repo that installs the packed package runs a hook that imports it by name', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  await using packed = await new TemporaryFiles().directory('git-hooks-');
  const repo = await formatRepository(folder.path, formatOnly);
  // The hook as a repo writes it: the package by name, from node_modules.
  await repo.write(
    '.husky/pre-commit.ts',
    `#!/usr/bin/env node\n${formatOnly}`,
  );
  // npm pack gives the files that npm publish uploads. The repo's own
  // Prettier, which formatRepository links, is the peer dependency, and
  // @zukhruf/async, @zukhruf/fs and @zukhruf/process are the dependencies that
  // npm would install beside the package.
  const pack = await new Command(
    'npm',
    ['pack', `--pack-destination=${packed.path}`],
    { env: process.env, clock: globalThis, cwd: packageRoot },
  ).run();
  if (pack.exitCode !== 0) throw new ExitError('npm pack', pack);
  const installed = join(repo.root, 'node_modules/@zukhruf/git-hooks');
  await mkdir(installed, { recursive: true });
  const extract = await new Command(
    'tar',
    [
      '-xzf',
      join(packed.path, pack.stdout.trim()),
      '-C',
      installed,
      '--strip-components=1',
    ],
    { env: process.env, clock: globalThis },
  ).run();
  if (extract.exitCode !== 0) throw new ExitError('tar', extract);
  for (const dependency of [
    '@zukhruf/async',
    '@zukhruf/fs',
    '@zukhruf/process',
  ]) {
    await symlink(
      join(zukhrufModules, dependency),
      join(repo.root, 'node_modules', dependency),
    );
  }
  await repo.write('a.ts', 'const a=1\n');
  await repo.git('add', 'a.ts');

  // Act
  const result = await repo.commit('unformatted');

  // Assert
  assert.notEqual(result.code, 0, 'a.ts is unformatted');
  assert.match(
    result.stderr,
    /is not formatted:\n\s+a\.ts$/m,
    'The installed package must run the format step and list a.ts',
  );
});

test('a staged link is not checked as source: the link to the hook and a CLAUDE.md link to AGENTS.md do not stop the commit', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await formatRepository(folder.path, formatOnly);
  await repo.write('AGENTS.md', '# Agents\n');
  await symlink('AGENTS.md', join(repo.root, 'CLAUDE.md'));
  await repo.git('add', '.husky/pre-commit', 'AGENTS.md', 'CLAUDE.md');

  // Act
  const result = await repo.commit('links');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.equal(
    await repo.git('show', '--name-only', '--format=', 'HEAD'),
    '.husky/pre-commit\nAGENTS.md\nCLAUDE.md\n',
    'The commit must hold both links and AGENTS.md',
  );
});
