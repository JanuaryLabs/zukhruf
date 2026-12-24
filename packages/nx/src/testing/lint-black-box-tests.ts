import { relative } from 'node:path';

import type { Tree } from '@nx/devkit';
import { ESLint, type Linter } from 'eslint';
import { defineConfig } from 'eslint/config';

import zukhruf from '@zukhruf/eslint';
import { TemporaryFiles } from '@zukhruf/fs';

import { changes } from './generator-tree.ts';

function config(): Linter.Config[] {
  const parser = zukhruf.configs['base']?.find(
    (block) =>
      block.name === 'zukhruf/base/recommended > typescript-eslint/base',
  )?.languageOptions?.parser;
  const tests = zukhruf.configs['tests']?.find(
    (block) => block.plugins?.['tests'] !== undefined,
  )?.plugins?.['tests'];
  if (parser === undefined || tests === undefined) {
    throw new Error(
      '@zukhruf/eslint has no parser in its base config, or no plugin "tests" in its tests config.',
    );
  }
  return defineConfig({
    files: ['**/*.{ts,tsx}'],
    plugins: { tests },
    languageOptions: { parser },
    rules: {
      'tests/no-app-code-import': 'error',
      'tests/no-backing-service-import': 'error',
    },
  });
}

/**
 * The findings of the two rules on the tests of a server app, the only rules
 * on, as `<path>:<line> <rule>`. They find the app and its web client from the
 * manifests on disk, so the files of `tree` are written into a folder.
 */
export async function lintBlackBoxTests(tree: Tree): Promise<string[]> {
  const files: Record<string, string> = {};
  for (const [path, content] of changes(tree)) {
    if (content !== undefined) files[path] = content;
  }
  await using folder = await new TemporaryFiles().directory('zukhruf-nx-', {
    files,
  });
  const eslint = new ESLint({
    cwd: folder.path,
    overrideConfigFile: true,
    overrideConfig: config(),
  });
  const results = await eslint.lintFiles(['apps', 'packages']);
  return results.flatMap(({ filePath, messages }) =>
    messages.map(
      ({ line, ruleId }) =>
        `${relative(folder.path, filePath)}:${line} ${String(ruleId)}`,
    ),
  );
}
