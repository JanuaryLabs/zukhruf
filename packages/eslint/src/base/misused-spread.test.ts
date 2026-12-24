import assert from 'node:assert/strict';
import { basename } from 'node:path';
import { describe, test } from 'node:test';

import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { fixtureConfig, lint } from '../testing/run-eslint.ts';

// `types: []` keeps the fixture from loading @types the temporary folder does
// not have; `esnext` brings Map.
const tsconfig = JSON.stringify({
  compilerOptions: {
    strict: true,
    noEmit: true,
    target: 'esnext',
    module: 'nodenext',
    types: [],
  },
  include: ['**/*.ts'],
});

describe('misused-spread', () => {
  test('base reports a Map and a class instance spread into an object, and passes a plain object spread', async () => {
    // Arrange: the Map is the shape of a bug that shipped in agent-plugin's
    // scorer, which read `{}` from a spread Map of scores.
    await using workspace = await fixtureWorkspace({
      'nx.json': '{}',
      'tsconfig.json': tsconfig,
      'eslint.config.mjs': fixtureConfig(
        `{ plugins: { zukhruf }, extends: ['zukhruf/base'] }`,
      ),
      'src/map.ts': [
        `const scores = new Map([['q1', 0.5]]);`,
        `export const copy = { ...scores };`,
        ``,
      ].join('\n'),
      'src/instance.ts': [
        `class Interval {`,
        `  readonly low = 0;`,
        `  width(): number {`,
        `    return 1;`,
        `  }`,
        `}`,
        `export const copy = { ...new Interval() };`,
        ``,
      ].join('\n'),
      'src/plain.ts': [
        `const scores = { q1: 0.5 };`,
        `export const copy = { ...scores };`,
        ``,
      ].join('\n'),
    });

    // Act
    const findings = await lint(workspace.root, ['src']);

    // Assert
    const misusedSpread = findings
      .filter(({ ruleId }) => ruleId === '@typescript-eslint/no-misused-spread')
      .map(({ file }) => basename(file))
      .toSorted();
    assert.deepEqual(misusedSpread, ['instance.ts', 'map.ts']);
  });
});
