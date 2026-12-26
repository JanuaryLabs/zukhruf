import assert from 'node:assert/strict';
import { test } from 'node:test';

import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { fixtureConfig, lint } from '../testing/run-eslint.ts';

const shapes = [
  `const own = Symbol('own');`,
  `export interface Mark { readonly [own]: string }`,
  `export type * as names from './names.ts';`,
  `import type * as others from './names.ts';`,
  `export type { others };`,
  ``,
].join('\n');

test('base reports a symbol key and a namespace export in shipped code, and not in tests or test helpers', async () => {
  // Arrange
  await using workspace = await fixtureWorkspace({
    'nx.json': '{}',
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        allowImportingTsExtensions: true,
        target: 'esnext',
        module: 'nodenext',
        types: [],
      },
      include: ['**/*.ts'],
    }),
    'eslint.config.mjs': fixtureConfig(
      `{ plugins: { zukhruf }, extends: ['zukhruf/base'] }`,
    ),
    'src/names.ts': 'export type Name = string;\n',
    'src/marks.ts': shapes,
    'src/marks.test.ts': shapes,
    'src/testing/marks.ts': shapes.replaceAll('./names.ts', '../names.ts'),
  });

  // Act
  const findings = await lint(workspace.root, ['src']);

  // Assert
  const reported = findings
    .filter(({ ruleId }) =>
      ['zukhruf/no-own-symbol-key', 'zukhruf/no-namespace-export'].includes(
        ruleId ?? '',
      ),
    )
    .map(
      ({ file, ruleId, line }) =>
        `${file.slice(workspace.root.length + 1)}:${line} ${String(ruleId)}`,
    )
    .toSorted();
  assert.deepEqual(reported, [
    'src/marks.ts:2 zukhruf/no-own-symbol-key',
    'src/marks.ts:3 zukhruf/no-namespace-export',
    'src/marks.ts:5 zukhruf/no-namespace-export',
  ]);
});
