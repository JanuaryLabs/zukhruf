import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import {
  fixed,
  fixtureConfig,
  lint,
  printConfig,
} from '../testing/run-eslint.ts';
import { isRecord } from '../unknown-values.ts';

const files = {
  'nx.json': '{}',
  // `types: []` keeps the fixture from loading @types the temporary folder
  // does not have.
  'tsconfig.json': JSON.stringify({
    compilerOptions: {
      strict: true,
      noEmit: true,
      target: 'esnext',
      module: 'nodenext',
      allowImportingTsExtensions: true,
      types: [],
    },
    include: ['**/*.ts'],
  }),
  'eslint.config.mjs': fixtureConfig(
    `{ plugins: { zukhruf }, extends: ['zukhruf/base'] }`,
  ),
  // A package with a subpath export, as zod ships `zod/mini`.
  'node_modules/zod/package.json': JSON.stringify({
    name: 'zod',
    type: 'module',
    exports: { '.': './index.js', './mini': './mini/index.js' },
  }),
  'node_modules/zod/index.js': 'export const z = {};\n',
  'node_modules/zod/mini/index.js': 'export const z = {};\n',
  // A scoped package whose subpath names a file of its dist, with .js.
  'node_modules/@scope/pkg/package.json': JSON.stringify({
    name: '@scope/pkg',
    type: 'module',
    exports: { './sub.js': './dist/sub.js' },
  }),
  'node_modules/@scope/pkg/dist/sub.js': 'export const sub = 1;\n',
  // A subpath import whose target in package.json carries the extension.
  'package.json': JSON.stringify({
    name: 'fixture',
    type: 'module',
    imports: { '#lib/*': './src/lib/*.ts' },
  }),
  'src/a.ts': 'export const a = 1;\n',
  'src/b.ts': 'export interface B { b: number }\n',
  'src/lib/c.ts': 'export const c = 1;\n',
};

const extensionFindings = (
  findings: { ruleId: string | null; message: string }[],
) =>
  findings
    .filter(({ ruleId }) => ruleId === 'import-x/extensions')
    .map(({ message }) => message);

// Each test starts processes of its own over a workspace of its own, so the
// tests run at the same time.
describe('relative-import-extensions', () => {
  test('base reports as an error a relative import of a .ts file that names it .js, also in a type import', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      ...files,
      'src/main.ts': [
        `import { a } from './a.js';`,
        `import type { B } from './b.js';`,
        `export const value: B = { b: a };`,
        ``,
      ].join('\n'),
    });

    // Act
    const findings = await lint(workspace.root, ['src']);
    const config = await printConfig(workspace.root, 'src/main.ts');

    // Assert
    assert.deepEqual(extensionFindings(findings), [
      'Unexpected use of file extension "js" for "./a.js"',
      'Unexpected use of file extension "js" for "./b.js"',
    ]);
    const rules = isRecord(config) ? config['rules'] : undefined;
    const entry = isRecord(rules) ? rules['import-x/extensions'] : undefined;
    assert.ok(Array.isArray(entry));
    assert.equal(entry[0], 2);
  });

  test('base --fix rewrites a relative .js import of a .ts file to name the .ts file', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      ...files,
      'src/main.ts': [
        `import { a } from './a.js';`,
        `import type { B } from './b.js';`,
        `export const value: B = { b: a };`,
        ``,
      ].join('\n'),
    });

    // Act
    const output = await fixed(workspace.root, 'src/main.ts');

    // Assert
    assert.equal(
      output,
      [
        `import { a } from './a.ts';`,
        `import type { B } from './b.ts';`,
        `export const value: B = { b: a };`,
        ``,
      ].join('\n'),
    );
  });

  test('base skips a relative import into a dist folder, which names built JavaScript, and reports a file whose name starts with dist', async () => {
    // Arrange: a type test of published output imports the built dist.
    await using workspace = await fixtureWorkspace({
      ...files,
      'dist/x.js': 'export const x = 1;\n',
      'src/dist/index.js': 'export const index = 1;\n',
      'src/sub/dist/y.js': 'export const y = 1;\n',
      'src/sub/distance.ts': 'export const distance = 1;\n',
      'src/sub/dist-utils.ts': 'export const utils = 1;\n',
      'src/sub/main.ts': [
        `import { index } from '../dist/index.js';`,
        `import { x } from '../../dist/x.js';`,
        `import { y } from './dist/y.js';`,
        `import { distance } from './distance.js';`,
        `import { utils } from './dist-utils.js';`,
        `export const value = index + x + y + distance + utils;`,
        ``,
      ].join('\n'),
    });

    // Act
    const findings = await lint(workspace.root, ['src']);

    // Assert
    assert.deepEqual(extensionFindings(findings), [
      'Unexpected use of file extension "js" for "./distance.js"',
      'Unexpected use of file extension "js" for "./dist-utils.js"',
    ]);
  });

  test('base reports a relative import and a relative type import that have no extension', async () => {
    // Arrange: a declaration file that imports './deriver' fails under nodenext (TS2835).
    await using workspace = await fixtureWorkspace({
      ...files,
      'src/main.ts': [
        `import { a } from './a';`,
        `import type { B } from './b';`,
        `export const value: B = { b: a };`,
        ``,
      ].join('\n'),
    });

    // Act
    const findings = await lint(workspace.root, ['src']);

    // Assert
    assert.deepEqual(extensionFindings(findings), [
      'Missing file extension "ts" for "./a"',
      'Missing file extension "ts" for "./b"',
    ]);
  });

  test('base accepts a relative import with .ts, a package, a package subpath with .js and a subpath import', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      ...files,
      'src/main.ts': [
        `import { a } from './a.ts';`,
        `import type { B } from './b.ts';`,
        `import { z } from 'zod';`,
        `import { z as mini } from 'zod/mini';`,
        `import { sub } from '@scope/pkg/sub.js';`,
        `import { c } from '#lib/c';`,
        `export const value: B = { b: a + c + sub };`,
        `export { z, mini };`,
        ``,
      ].join('\n'),
    });

    // Act
    const findings = await lint(workspace.root, ['src']);

    // Assert
    assert.deepEqual(extensionFindings(findings), []);
  });
});
