import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { Command, ExitError } from '@zukhruf/process';

import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { fixtureConfig, lint } from '../testing/run-eslint.ts';

const config = fixtureConfig(`{
  plugins: { zukhruf },
  extends: ['zukhruf/markdown'],
}`);

const RULE = 'zukhruf/no-line-citation';

/** Makes `root` a git repo that tracks each of its files. */
async function trackAll(root: string): Promise<void> {
  for (const args of [
    ['init', '--quiet'],
    ['add', '--all'],
  ]) {
    const run = await new Command('git', args, {
      env: process.env,
      clock: globalThis,
      cwd: root,
      name: 'git',
    }).run();
    if (run.exitCode !== 0) throw new ExitError('git', run);
  }
}

// Each test starts processes of its own over a repo of its own, so the tests
// run at the same time.
describe('no-line-citation', () => {
  test('a path with a folder that ends a tracked file and a line is reported, with a range or a column too', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      'eslint.config.mjs': config,
      'packages/run/src/score.ts': 'export const score = 1;\n',
      'README.md': `# Run

The score comes from packages/run/src/score.ts:12.

See \`src/score.ts:3-9\` and run/src/score.ts:4:2.
`,
    });
    await trackAll(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['.']);

    // Assert
    assert.deepEqual(
      findings.map(({ ruleId, line, message }) => ({ ruleId, line, message })),
      [
        {
          ruleId: RULE,
          line: 3,
          message:
            'Cite packages/run/src/score.ts by its symbol (function, class or type) and file, not by line 12: a line number drifts on every edit.',
        },
        {
          ruleId: RULE,
          line: 5,
          message:
            'Cite src/score.ts by its symbol (function, class or type) and file, not by line 3: a line number drifts on every edit.',
        },
        {
          ruleId: RULE,
          line: 5,
          message:
            'Cite run/src/score.ts by its symbol (function, class or type) and file, not by line 4: a line number drifts on every edit.',
        },
      ],
    );
  });

  test('a bare file name that one tracked file has is reported', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      'eslint.config.mjs': config,
      'packages/run/src/score.ts': 'export const score = 1;\n',
      'docs/guide.md': 'The score comes from score.ts:12.\n',
    });
    await trackAll(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['.']);

    // Assert
    assert.deepEqual(
      findings.map(({ ruleId, line }) => ({ ruleId, line })),
      [{ ruleId: RULE, line: 1 }],
    );
  });

  test('a bare file name that two tracked files share is not reported', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      'eslint.config.mjs': config,
      'packages/run/src/score.ts': 'export const score = 1;\n',
      'packages/judge/src/score.ts': 'export const score = 2;\n',
      'docs/guide.md': 'The score comes from score.ts:12.\n',
    });
    await trackAll(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['.']);

    // Assert
    assert.deepEqual(findings, []);
  });

  test('a path that no tracked file has, such as a file of an upstream package, is not reported', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      'eslint.config.mjs': config,
      'packages/run/src/score.ts': 'export const score = 1;\n',
      'docs/guide.md': `ESLint resolves it in lib/linter/linter.js:120, and pytrec_eval in \`trec_eval/measures.py:40\`.

A score.ts that this repo does not have, src/other/score.ts:9, is not cited either.
`,
    });
    await trackAll(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['.']);

    // Assert
    assert.deepEqual(findings, []);
  });

  test('a citation of a tracked file without a line is not reported', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      'eslint.config.mjs': config,
      'packages/run/src/score.ts': 'export const score = 1;\n',
      'docs/guide.md':
        'The `score` constant of packages/run/src/score.ts sets it; see `score.ts`.\n',
    });
    await trackAll(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['.']);

    // Assert
    assert.deepEqual(findings, []);
  });

  test('a doc outside a git repo is not reported', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      'eslint.config.mjs': config,
      'packages/run/src/score.ts': 'export const score = 1;\n',
      'docs/guide.md': 'The score comes from packages/run/src/score.ts:12.\n',
    });

    // Act
    const findings = await lint(workspace.root, ['.']);

    // Assert
    assert.deepEqual(findings, []);
  });

  test('the config skips api-extractor reports and ADRs', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      'eslint.config.mjs': config,
      'packages/run/src/score.ts': 'export const score = 1;\n',
      'packages/run/etc/run.api.md': 'See packages/run/src/score.ts:12.\n',
      'packages/run/docs/adr/0001-score.md':
        'The score comes from packages/run/src/score.ts:12.\n',
      'docs/guide.md': 'The score comes from packages/run/src/score.ts:12.\n',
    });
    await trackAll(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['.']);

    // Assert
    assert.deepEqual(
      findings.map(({ file, ruleId }) => ({ file, ruleId })),
      [{ file: workspace.path('docs/guide.md'), ruleId: RULE }],
    );
  });
});
