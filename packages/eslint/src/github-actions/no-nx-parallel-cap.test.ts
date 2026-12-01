import assert from 'node:assert/strict';
import { availableParallelism } from 'node:os';
import { describe, test } from 'node:test';

import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { fixtureConfig, lint } from '../testing/run-eslint.ts';

const config = fixtureConfig(`{
  plugins: { zukhruf },
  extends: ['zukhruf/github-actions'],
}`);

const RULE = 'zukhruf/no-nx-parallel-cap';

// Each test starts processes of its own over a workspace of its own, so the
// tests run at the same time, as many as this machine's processors.
describe('no-nx-parallel-cap', { concurrency: availableParallelism() }, () => {
  test('an NX_PARALLEL below 100% in the env of a workflow, a job or a step is reported', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      'eslint.config.mjs': config,
      '.github/workflows/ci.yml': `on: push
env:
  NX_PARALLEL: 3
jobs:
  test:
    runs-on: ubuntu-latest
    env:
      NX_PARALLEL: 50%
    steps:
      - run: npx nx affected -t test
        env:
          NX_PARALLEL: '\${{ vars.CAP }}'
`,
    });

    // Act
    const findings = await lint(workspace.root, ['.']);

    // Assert
    assert.deepEqual(
      findings.map(({ ruleId, line }) => ({ ruleId, line })),
      [
        { ruleId: RULE, line: 3 },
        { ruleId: RULE, line: 8 },
        { ruleId: RULE, line: 12 },
      ],
    );
    assert.match(findings[0]?.message ?? '', /100%/);
  });

  test('--parallel on an Nx command and an NX_PARALLEL set in a run script are reported', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      'eslint.config.mjs': config,
      '.github/workflows/ci.yml': `on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: npx nx affected -t test --parallel=1
      - run: |
          npx nx run-many -t build \\
            --parallel 2
      - run: NX_PARALLEL=4 npx nx affected -t lint
`,
    });

    // Act
    const findings = await lint(workspace.root, ['.']);

    // Assert
    assert.deepEqual(
      findings.map(({ ruleId, line }) => ({ ruleId, line })),
      [
        { ruleId: RULE, line: 6 },
        { ruleId: RULE, line: 7 },
        { ruleId: RULE, line: 10 },
      ],
    );
  });

  test('NX_PARALLEL: 100%, a --parallel flag of a command that is not Nx, and a read of NX_PARALLEL pass', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      'eslint.config.mjs': config,
      '.github/workflows/ci.yml': `on: push
env:
  NX_PARALLEL: 100%
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: NX_PARALLEL=100% npx nx affected -t test
      - run: node tools/split.ts --parallel "$NX_PARALLEL" >> "$GITHUB_OUTPUT"
`,
    });

    // Act
    const findings = await lint(workspace.root, ['.']);

    // Assert
    assert.deepEqual(findings, []);
  });
});
