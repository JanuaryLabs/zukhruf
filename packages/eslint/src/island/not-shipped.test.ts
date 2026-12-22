import assert from 'node:assert/strict';

import { describe, test } from '@zukhruf/parameterized-test';

import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { fixtureConfig, lint } from '../testing/run-eslint.ts';

// A program reads its environment and the time, and prints.
const program = `console.log(process.env['TARGET'], Date.now());\nexport {};\n`;

// Each test starts processes of its own over a workspace of its own, so the
// tests run at the same time.
describe('island/recommended leaves code that is not shipped alone', () => {
  void test.each(
    [
      { label: 'an eval', file: 'packages/search/eval/run.ts' },
      { label: 'a benchmark', file: 'packages/search/bench/search.bench.ts' },
      { label: 'an end-to-end check', file: 'packages/search/e2e/smoke.ts' },
      {
        label: 'the program of an image',
        file: 'packages/search/src/indexer.image/host.ts',
      },
    ],
    ({ label, file }) =>
      test(`${label} of an island may read its environment and the time, and print`, async () => {
        // Arrange: the same program in the island's shipped source.
        await using workspace = await fixtureWorkspace({
          'nx.json': '{}',
          'tsconfig.json': JSON.stringify({
            compilerOptions: { strict: true, noEmit: true, types: [] },
            include: ['**/*.ts'],
          }),
          'eslint.config.mjs': fixtureConfig(
            `{ plugins: { zukhruf, island }, extends: ['zukhruf/base', 'island/recommended'] }`,
          ),
          'packages/search/project.json': JSON.stringify({
            tags: ['layer:island'],
          }),
          'packages/search/src/index.ts': program,
          [file]: program,
        });

        // Act
        const findings = await lint(workspace.root, ['packages']);

        // Assert
        const island = findings.filter(({ ruleId }) =>
          ruleId?.startsWith('island/'),
        );
        assert.deepEqual(
          new Set(island.map(({ file: reported }) => reported)),
          new Set([workspace.path('packages/search/src/index.ts')]),
        );
        assert.deepEqual(
          new Set(island.map(({ ruleId }) => ruleId)),
          new Set([
            'island/no-console',
            'island/no-process-env',
            'island/no-ambient-time',
          ]),
        );
      }),
  );
});
