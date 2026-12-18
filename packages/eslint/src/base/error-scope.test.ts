import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { errorsPackage, errorsTsconfig } from '../testing/errors-package.ts';
import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { fixtureConfig, lint } from '../testing/run-eslint.ts';

// Each mistake once: a scope of another package, a second scope, a subclass
// of a leaf, and a second brand of one name.
const mistakes = [
  `import { ErrorScope } from '@zukhruf/errors';`,
  `const errors = new ErrorScope('@x/pool');`,
  `const other = new ErrorScope('@x/queue');`,
  `export class DisposedError extends Error {`,
  `  override readonly name = 'DisposedError';`,
  `  static {`,
  `    errors.brand(this, 'DisposedError');`,
  `    other.brand(this, 'DisposedError');`,
  `  }`,
  `}`,
  `export class ClosedError extends DisposedError {}`,
  `export class OtherDisposedError extends Error {`,
  `  static {`,
  `    errors.brand(this, 'DisposedError');`,
  `  }`,
  `}`,
  ``,
].join('\n');

// Each test starts processes of its own over a workspace of its own, so the
// tests run at the same time.
describe('error-scope', () => {
  test('base reports the scope, leaf and name mistakes in shipped code, and not in tests or test helpers', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      ...errorsPackage,
      'nx.json': '{}',
      'package.json': JSON.stringify({ name: '@x/pool', type: 'module' }),
      'tsconfig.json': errorsTsconfig,
      'eslint.config.mjs': fixtureConfig(
        `{ plugins: { zukhruf }, extends: ['zukhruf/base'] }`,
      ),
      'src/errors.ts': mistakes,
      'src/errors.test.ts': mistakes,
      'src/testing/errors.ts': mistakes,
    });

    // Act
    const findings = await lint(workspace.root, ['src']);

    // Assert
    const reported = findings
      .filter(({ ruleId }) =>
        [
          'zukhruf/no-foreign-error-scope',
          'zukhruf/one-error-scope',
          'zukhruf/no-leaf-error-subclass',
          'zukhruf/unique-error-name',
        ].includes(ruleId ?? ''),
      )
      .map(
        ({ file, ruleId, line }) =>
          `${file.slice(workspace.root.length + 1)}:${line} ${ruleId}`,
      )
      .toSorted();
    assert.deepEqual(reported, [
      'src/errors.ts:11 zukhruf/no-leaf-error-subclass',
      'src/errors.ts:14 zukhruf/unique-error-name',
      'src/errors.ts:3 zukhruf/no-foreign-error-scope',
      'src/errors.ts:3 zukhruf/one-error-scope',
      'src/errors.ts:8 zukhruf/unique-error-name',
    ]);
  });
});
