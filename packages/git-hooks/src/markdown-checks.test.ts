import assert from 'node:assert/strict';
import { test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';

import { lintedRepository } from './testing/linted-repository.ts';

const markdownChecksOnly = `import { MarkdownChecks, preCommit } from '@zukhruf/git-hooks';
await preCommit([new MarkdownChecks()]);
`;

// The repo's ESLint config: a heading that skips a level breaks the lint of a
// markdown file, the way a line citation breaks zukhruf/no-line-citation.
const eslintConfig = `import markdown from '${import.meta.resolve('@eslint/markdown')}';

export default [
  {
    files: ['**/*.md'],
    plugins: { markdown },
    language: 'markdown/commonmark',
    rules: { 'markdown/heading-increment': 'error' },
  },
];
`;

const skipped = `# Guide

Some text.

### Details
`;
const clean = `# Guide

Some text.

## Details
`;

test('a commit that stages a markdown file which breaks the repo lint is stopped, and the hook names the file, the line, the message and the rule', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await lintedRepository(
    folder.path,
    markdownChecksOnly,
    eslintConfig,
  );
  await repo.write('docs/guide.md', skipped);
  await repo.git('add', '.');

  // Act
  const result = await repo.commit('add the guide');

  // Assert
  assert.notEqual(result.code, 0);
  assert.match(
    result.stderr,
    /docs\/guide\.md:5 {2}Heading level skipped from 1 to 3\. {2}markdown\/heading-increment/,
  );
});

test('a commit that stages a clean markdown file passes', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await lintedRepository(
    folder.path,
    markdownChecksOnly,
    eslintConfig,
  );
  await repo.write('GLOSSARY.md', clean);
  await repo.git('add', '.');

  // Act
  const result = await repo.commit('add the glossary');

  // Assert
  assert.equal(result.code, 0, result.stderr);
});

test('a commit that stages no markdown file passes, though a committed markdown file breaks the lint', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await lintedRepository(
    folder.path,
    markdownChecksOnly,
    eslintConfig,
  );
  await repo.write('README.md', skipped);
  await repo.git('add', '.');
  await repo.git('commit', '--no-verify', '--quiet', '-m', 'base');
  await repo.write('src/index.ts', 'export const a = 1;\n');
  await repo.git('add', 'src/index.ts');

  // Act
  const result = await repo.commit('touch the source only');

  // Assert
  assert.equal(result.code, 0, result.stderr);
});

test('a commit that deletes a markdown file which breaks the lint passes', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await lintedRepository(
    folder.path,
    markdownChecksOnly,
    eslintConfig,
  );
  await repo.write('docs/old.md', skipped);
  await repo.git('add', '.');
  await repo.git('commit', '--no-verify', '--quiet', '-m', 'base');
  await repo.git('rm', '--quiet', 'docs/old.md');

  // Act
  const result = await repo.commit('delete old');

  // Assert
  assert.equal(result.code, 0, result.stderr);
});
