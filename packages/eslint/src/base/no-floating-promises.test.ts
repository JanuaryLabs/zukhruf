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

const queueTest = [
  `import { describe, it, suite, test } from 'node:test';`,
  `import * as parameterized from '@zukhruf/parameterized-test';`,
  `const drain = async (): Promise<void> => {};`,
  `test('drains');`,
  `test.todo('drains');`,
  `test.skip('drains');`,
  `test.only('drains');`,
  `it.skip('drains');`,
  `describe.todo('queue');`,
  `suite.only('queue');`,
  `parameterized.test.todo('drains');`,
  `parameterized.test.each([1], (size) => test(String(size)));`,
  `parameterized.suite.each([1], (size) => suite(String(size)));`,
  `drain();`,
  ``,
];

describe('no-floating-promises', () => {
  test('base passes each call that registers a test or a suite, and reports a floating promise of the file itself', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      'nx.json': '{}',
      'tsconfig.json': tsconfig,
      'eslint.config.mjs': fixtureConfig(
        `{ plugins: { zukhruf }, extends: ['zukhruf/base'] }`,
      ),
      'node_modules/@zukhruf/parameterized-test/package.json': JSON.stringify({
        name: '@zukhruf/parameterized-test',
        version: '1.0.0',
        types: './index.d.ts',
      }),
      'node_modules/@zukhruf/parameterized-test/index.d.ts': [
        `import { suite as nodeSuite, test as nodeTest } from 'node:test';`,
        `declare function each<Row>(rows: readonly Row[], register: (row: Row, index: number) => Promise<void>): Promise<void>;`,
        `export declare const suite: typeof nodeSuite & { each: typeof each };`,
        `export declare const test: typeof nodeTest & { each: typeof each };`,
        ``,
      ].join('\n'),
      'src/queue.test.ts': queueTest.join('\n'),
    });

    // Act
    const findings = await lint(workspace.root, ['src']);

    // Assert
    const reported = findings
      .filter(
        ({ ruleId }) => ruleId === '@typescript-eslint/no-floating-promises',
      )
      .map(({ line }) => queueTest[line - 1]);
    assert.deepEqual(reported, ['drain();']);
  });
});
