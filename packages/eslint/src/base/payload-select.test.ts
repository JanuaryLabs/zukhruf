import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { nodeTypeRoots } from '../testing/node-type-roots.ts';
import { fixtureConfig, lint } from '../testing/run-eslint.ts';

const tsconfig = JSON.stringify({
  compilerOptions: {
    strict: true,
    noEmit: true,
    target: 'esnext',
    module: 'nodenext',
    types: ['node'],
    typeRoots: nodeTypeRoots,
  },
  include: ['**/*.ts'],
});

const route = [
  `import { validate } from '@sdk-it/hono/runtime';`,
  `declare const enabled: boolean;`,
  `export const input = validate((payload) => ({`,
  `  page: { select: enabled ? payload.query.page : undefined, against: enabled },`,
  `}));`,
  ``,
].join('\n');

// Each test starts processes of its own over a workspace of its own, so the
// tests run at the same time.
describe('payload-select', () => {
  test('base reports a select that is no read of the payload in shipped code, and not in tests, test helpers and fixtures', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      'nx.json': '{}',
      'tsconfig.json': tsconfig,
      'eslint.config.mjs': fixtureConfig(
        `{ plugins: { zukhruf }, extends: ['zukhruf/base'] }`,
      ),
      'src/route.ts': route,
      'src/route.test.ts': route,
      'src/testing/route.ts': route,
      'src/route.fixture.ts': route,
    });

    // Act
    const findings = await lint(workspace.root, ['src']);

    // Assert
    const reported = findings
      .filter(({ ruleId }) => ruleId === 'zukhruf/require-payload-select')
      .map(({ file }) => file.slice(workspace.root.length + 1));
    assert.deepEqual(reported, ['src/route.ts']);
  });
});
