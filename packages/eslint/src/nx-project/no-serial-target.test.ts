import assert from 'node:assert/strict';
import { test } from 'node:test';

import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { jsonRuleTester } from '../testing/rule-tester.ts';
import { fixtureConfig, lint } from '../testing/run-eslint.ts';
import rule from './no-serial-target.ts';

const ruleTester = jsonRuleTester();

test('a project.json target that sets parallelism false is reported', () => {
  // Arrange
  const code = JSON.stringify({
    targets: { test: { parallelism: false }, build: { command: 'tsc -b' } },
  });

  // Act + Assert
  ruleTester.run('no-serial-target', rule, {
    valid: [],
    invalid: [
      {
        code,
        filename: 'packages/lib/project.json',
        errors: [{ messageId: 'serialTarget', data: { target: 'test' } }],
      },
    ],
  });
});

test('a target in the nx key of a package.json that sets parallelism false is reported', () => {
  // Arrange
  const code = JSON.stringify({
    name: '@acme/lib',
    nx: { targets: { e2e: { command: 'node e2e.ts', parallelism: false } } },
  });

  // Act + Assert
  ruleTester.run('no-serial-target', rule, {
    valid: [],
    invalid: [
      {
        code,
        filename: 'packages/lib/package.json',
        errors: [{ messageId: 'serialTarget', data: { target: 'e2e' } }],
      },
    ],
  });
});

test('a target default of nx.json that sets parallelism false is reported, as an object and as a filtered array entry', () => {
  // Arrange
  const code = JSON.stringify({
    targetDefaults: {
      lint: { cache: true, parallelism: false },
      test: [
        { dependsOn: ['^build'] },
        { filter: { projects: ['tag:test:docker'] }, parallelism: false },
      ],
    },
  });

  // Act + Assert
  ruleTester.run('no-serial-target', rule, {
    valid: [],
    invalid: [
      {
        code,
        filename: 'nx.json',
        errors: [
          { messageId: 'serialTarget', data: { target: 'lint' } },
          { messageId: 'serialTarget', data: { target: 'test' } },
        ],
      },
    ],
  });
});

test('parallelism true, a target without the key, and a parallelism key outside the targets pass', () => {
  // Arrange: a package.json key named parallelism is not an Nx target's.
  const projectJson = JSON.stringify({
    targets: { test: { parallelism: true }, build: { command: 'tsc -b' } },
  });
  const packageJson = JSON.stringify({ name: 'lib', parallelism: false });
  const nxJson = JSON.stringify({
    parallel: 4,
    targetDefaults: { test: [{ cache: true }] },
  });

  // Act + Assert
  ruleTester.run('no-serial-target', rule, {
    valid: [
      { code: projectJson, filename: 'packages/lib/project.json' },
      { code: packageJson, filename: 'packages/lib/package.json' },
      { code: nxJson, filename: 'nx.json' },
    ],
    invalid: [],
  });
});

test('the nx-project-json config lints the target defaults of nx.json', async () => {
  // Arrange
  await using workspace = await fixtureWorkspace({
    'eslint.config.mjs': fixtureConfig(`{
  plugins: { zukhruf },
  extends: ['zukhruf/nx-project-json'],
}`),
    'nx.json': JSON.stringify(
      { targetDefaults: { test: { parallelism: false } } },
      null,
      2,
    ),
  });

  // Act
  const findings = await lint(workspace.root, ['nx.json']);

  // Assert
  assert.deepEqual(
    findings.map(({ file, ruleId, line }) => ({ file, ruleId, line })),
    [
      {
        file: workspace.path('nx.json'),
        ruleId: 'zukhruf/no-serial-target',
        line: 4,
      },
    ],
  );
});

test('a command that runs node --test with --test-concurrency or --test-isolation=none is reported, in either flag form', () => {
  // Arrange
  const projectJson = JSON.stringify({
    targets: {
      prompt: {
        command:
          'node --test --test-timeout=300000 --test-concurrency=1 src/*.spec.ts',
      },
      unit: {
        executor: 'nx:run-commands',
        options: {
          commands: [
            'tsx --test --test-concurrency 4 src/a.test.ts',
            { command: 'node --test --test-isolation none src/b.test.ts' },
          ],
        },
      },
    },
  });
  const packageJson = JSON.stringify({
    name: '@acme/lib',
    nx: {
      targets: {
        e2e: { command: 'node --test --test-isolation=none e2e/*.test.ts' },
      },
    },
  });

  // Act + Assert
  ruleTester.run('no-serial-target', rule, {
    valid: [],
    invalid: [
      {
        code: projectJson,
        filename: 'packages/lib/project.json',
        errors: [
          {
            messageId: 'serialTestRun',
            data: { target: 'prompt', flag: '--test-concurrency=1' },
          },
          {
            messageId: 'serialTestRun',
            data: { target: 'unit', flag: '--test-concurrency' },
          },
          {
            messageId: 'serialTestRun',
            data: { target: 'unit', flag: '--test-isolation=none' },
          },
        ],
      },
      {
        code: packageJson,
        filename: 'packages/lib/package.json',
        errors: [
          {
            messageId: 'serialTestRun',
            data: { target: 'e2e', flag: '--test-isolation=none' },
          },
        ],
      },
    ],
  });
});

test('a node --test command without those flags, process isolation, and a run without --test pass', () => {
  // Arrange
  const projectJson = JSON.stringify({
    targets: {
      test: { command: 'node --test --test-timeout=300000 src/*.test.ts' },
      isolated: {
        command: 'node --test --test-isolation=process src/a.test.ts',
      },
      bench: { command: 'node bench.ts --test-concurrency=1' },
      script: { command: 'node --test-concurrency=1 script.ts' },
      other: {
        executor: '@acme/runner:test',
        options: { command: 'node --test --test-concurrency=1 a.test.ts' },
      },
    },
  });

  // Act + Assert
  ruleTester.run('no-serial-target', rule, {
    valid: [{ code: projectJson, filename: 'packages/lib/project.json' }],
    invalid: [],
  });
});
