import assert from 'node:assert/strict';
import { mkdir, symlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { type TemporaryDirectory, TemporaryFiles } from '@zukhruf/fs';

import { TypeScriptConsumer } from './index.ts';

const installed = join(import.meta.dirname, '../../../../node_modules');

const typescript = new TypeScriptConsumer();

/**
 * A workspace with the packages of a test: `packages/<name>` for a package of
 * the workspace, which `node_modules/<name>` links as npm does, and
 * `node_modules/<name>` for an installed one. It has the types of Node.js.
 */
async function workspace(
  files: Readonly<Record<string, string>>,
  linked: readonly string[] = [],
): Promise<TemporaryDirectory> {
  const folder = await new TemporaryFiles().directory('workspace-', { files });
  await link(folder.path, linked);
  return folder;
}

/** Links packages by hand until a test primitive does it (#7241). */
async function link(root: string, linked: readonly string[]): Promise<void> {
  const links = [
    ...['@types/node', 'undici-types'].map((name) => ({
      name,
      target: join(installed, name),
    })),
    ...linked.map((name) => ({
      name,
      target: join(root, 'packages', name),
    })),
  ];
  for (const { name, target } of links) {
    const path = join(root, 'node_modules', name);
    await mkdir(dirname(path), { recursive: true });
    await symlink(target, path);
  }
}

const manifest = (name: string): string =>
  JSON.stringify({ name, type: 'module', types: './index.d.ts' });

test('each error in a file of the consumer, of its types or of its syntax, is a diagnostic with its file, its line, its code and all lines of its message', async () => {
  // Arrange
  await using modules = await workspace({});
  await using consumer = await typescript.project({
    modules: join(modules.path, 'node_modules'),
    files: {
      'host.ts': `import { limit } from './deep/limit.js';

const text: string = limit;
`,
      'deep/limit.ts': `export const limit = 1;
export const parse: (text: string) => string = (text: number) => 'a';
`,
      'syntax.ts': 'export const text = ;\n',
    },
  });

  // Act
  const diagnostics = await consumer.diagnostics();

  // Assert
  assert.deepEqual(diagnostics, [
    {
      file: 'deep/limit.ts',
      line: 2,
      code: 2322,
      message: `Type '(text: number) => string' is not assignable to type '(text: string) => string'.
  Types of parameters 'text' and 'text' are incompatible.
    Type 'string' is not assignable to type 'number'.`,
    },
    {
      file: 'host.ts',
      line: 3,
      code: 2322,
      message: "Type 'number' is not assignable to type 'string'.",
    },
    {
      file: 'syntax.ts',
      line: 1,
      code: 1109,
      message: 'Expression expected.',
    },
  ]);
});

test('an error in a file of the consumer that is under node_modules is a diagnostic', async () => {
  // Arrange
  await using modules = await workspace({});
  await using consumer = await typescript.project({
    modules: join(modules.path, 'node_modules'),
    files: {
      'host.ts': 'export {};\n',
      'node_modules/stub/index.d.ts': 'export declare const absent: Absent;\n',
    },
  });

  // Act
  const diagnostics = await consumer.diagnostics();

  // Assert
  assert.deepEqual(diagnostics, [
    {
      file: 'node_modules/stub/index.d.ts',
      line: 1,
      code: 2304,
      message: "Cannot find name 'Absent'.",
    },
  ]);
});

test('an error that TypeScript gives only when it writes declarations is a diagnostic: a value whose type its package does not export', async () => {
  // Arrange
  await using modules = await workspace(
    {
      'packages/measures/package.json': JSON.stringify({
        name: 'measures',
        type: 'module',
        exports: { '.': { types: './index.d.ts' } },
      }),
      'packages/measures/index.d.ts': `import type { Hidden } from './hidden.js';
export declare function measure(): Hidden;
`,
      'packages/measures/hidden.d.ts': `export declare class Hidden {
  private readonly value;
}
`,
    },
    ['measures'],
  );
  await using consumer = await typescript.project({
    modules: join(modules.path, 'node_modules'),
    files: {
      'host.ts': `import { measure } from 'measures';
export const measured = measure();
`,
    },
  });

  // Act
  const diagnostics = await consumer.diagnostics();

  // Assert
  assert.deepEqual(
    diagnostics.map(({ file, line, code }) => ({ file, line, code })),
    [{ file: 'host.ts', line: 2, code: 2883 }],
  );
});

test('an error in the declarations of an installed package is left out, and the same error in those of a package of the workspace is a diagnostic', async () => {
  // Arrange
  const broken = 'export declare const absent: Absent;\n';
  await using modules = await workspace(
    {
      'node_modules/third-party/package.json': manifest('third-party'),
      'node_modules/third-party/index.d.ts': broken,
      'packages/own/package.json': manifest('own'),
      'packages/own/index.d.ts': broken,
    },
    ['own'],
  );
  await using consumer = await typescript.project({
    modules: join(modules.path, 'node_modules'),
    files: {
      'host.ts': `import * as own from 'own';
import * as thirdParty from 'third-party';
export type Loaded = [typeof own, typeof thirdParty];
`,
    },
  });

  // Act
  const diagnostics = await consumer.diagnostics();

  // Assert
  assert.deepEqual(diagnostics, [
    {
      file: 'node_modules/own/index.d.ts',
      line: 1,
      code: 2304,
      message: "Cannot find name 'Absent'.",
    },
  ]);
});

test('a package of notInstalled is not found, also from the declarations of another package, and the other packages of its scope are', async () => {
  // Arrange
  const driver = 'export interface Driver { readonly name: string }\n';
  await using modules = await workspace(
    {
      'node_modules/@drivers/one/package.json': manifest('@drivers/one'),
      'node_modules/@drivers/one/index.d.ts': driver,
      'node_modules/@drivers/two/package.json': manifest('@drivers/two'),
      'node_modules/@drivers/two/index.d.ts': driver,
      'packages/own/package.json': manifest('own'),
      'packages/own/index.d.ts': `import type { Driver as One } from '@drivers/one';
import type { Driver as Two } from '@drivers/two';
export type Drivers = [One, Two];
`,
    },
    ['own'],
  );
  const host = {
    modules: join(modules.path, 'node_modules'),
    files: { 'host.ts': "export type { Drivers } from 'own';\n" },
  };
  await using withoutOne = await typescript.project({
    ...host,
    notInstalled: ['@drivers/one'],
  });
  await using withBoth = await typescript.project(host);

  // Act
  const diagnostics = {
    withoutOne: await withoutOne.diagnostics(),
    withBoth: await withBoth.diagnostics(),
  };

  // Assert
  assert.deepEqual(diagnostics, {
    withoutOne: [
      {
        file: 'node_modules/own/index.d.ts',
        line: 1,
        code: 2307,
        message:
          "Cannot find module '@drivers/one' or its corresponding type declarations.",
      },
    ],
    withBoth: [],
  });
});

test('a name of notInstalled that modules does not have rejects with its path, so a misspelled name does not pass', async () => {
  await using modules = await workspace({});

  await assert.rejects(
    typescript.project({
      modules: join(modules.path, 'node_modules'),
      notInstalled: ['undici-types', 'msql'],
      files: { 'host.ts': 'export {};\n' },
    }),
    { code: 'ENOENT', path: join(modules.path, 'node_modules', 'msql') },
  );
});

test('an error at no place, such as the types of Node.js that are not installed, rejects with its code and message', async () => {
  await using modules = await workspace({});
  await using consumer = await typescript.project({
    modules: join(modules.path, 'node_modules'),
    notInstalled: ['@types/node'],
    files: { 'host.ts': "export const text: string = 'a';\n" },
  });

  await assert.rejects(
    consumer.diagnostics(),
    /^Error: TS2688: Cannot find type definition file for 'node'\./,
  );
});
