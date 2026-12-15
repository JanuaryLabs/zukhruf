import assert from 'node:assert/strict';

import { describe, test } from '@zukhruf/parameterized-test';

import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { fixtureConfig, lint } from '../testing/run-eslint.ts';

// `types: []` keeps the fixture from loading @types the temporary folder does
// not have.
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

const violation = `console.log = console.error;\n`;
const disabled = `// eslint-disable-next-line zukhruf/no-process-global-write -- a reason\n${violation}`;

const workspace = (files: Record<string, string>) =>
  fixtureWorkspace({
    'nx.json': '{}',
    'tsconfig.json': tsconfig,
    'eslint.config.mjs': fixtureConfig(
      `{ plugins: { zukhruf }, extends: ['zukhruf/base'] }`,
    ),
    ...files,
  });

// Each test starts processes of its own over a workspace of its own, so the
// tests run at the same time.
describe('inline config', () => {
  test('base reports a rule under a disable directive as it reports the rule without one', async () => {
    // Arrange
    await using fixture = await workspace({
      'src/disabled.ts': disabled,
      'src/plain.ts': violation,
    });

    // Act
    const findings = await lint(fixture.root, ['src']);

    // Assert
    const rules = (name: string) =>
      findings
        .filter(({ file, ruleId }) => file.endsWith(name) && ruleId !== null)
        .map(({ ruleId }) => ruleId);
    assert.deepEqual(rules('disabled.ts'), ['zukhruf/no-process-global-write']);
    assert.deepEqual(rules('disabled.ts'), rules('plain.ts'));
  });

  test('base warns that a disable directive has no effect', async () => {
    // Arrange
    await using fixture = await workspace({ 'src/disabled.ts': disabled });

    // Act
    const findings = await lint(fixture.root, ['src']);

    // Assert
    const notes = findings
      .filter(({ ruleId }) => ruleId === null)
      .map(({ line, message }) => ({ line, message }));
    assert.deepEqual(notes, [
      {
        line: 1,
        message:
          "'// eslint-disable-next-line zukhruf/no-process-global-write -- a reason' has no effect because you have 'noInlineConfig' setting in your config.",
      },
    ]);
  });

  void test.each(
    [{ file: 'src/disabled.mjs' }, { file: 'src/disabled.js' }],
    ({ file }) =>
      test(`base reports a rule under a disable directive in ${file} and warns that the directive has no effect`, async () => {
        // Arrange
        await using fixture = await workspace({ [file]: disabled });

        // Act
        const findings = await lint(fixture.root, ['src']);

        // Assert
        assert.deepEqual(
          findings.map(({ ruleId, line, message }) =>
            ruleId === null ? { line, message } : { line, ruleId },
          ),
          [
            {
              line: 1,
              message:
                "'// eslint-disable-next-line zukhruf/no-process-global-write -- a reason' has no effect because you have 'noInlineConfig' setting in your config.",
            },
            { line: 2, ruleId: 'zukhruf/no-process-global-write' },
          ],
        );
      }),
  );
});
