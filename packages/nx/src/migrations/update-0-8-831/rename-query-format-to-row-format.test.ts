import assert from 'node:assert/strict';

import { type Tree, writeJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { changes, generatorTree } from '../../testing/generator-tree.ts';
import renameQueryFormatToRowFormat, {
  ROW_FORMAT_RELEASE,
} from './rename-query-format-to-row-format.ts';

const prefix = 'rename-query-format-to-row-format:';

/** A pin below every release of capricious, so also below ROW_FORMAT_RELEASE. */
const old = '0.0.0-stage';
const newer = '99.0.0';

function manifestText(name: string, pins: object): string {
  return `${JSON.stringify({ name, ...pins }, null, 2)}\n`;
}

/** The text of each path, as the tree has it now. */
function texts(
  tree: Tree,
  paths: Iterable<string>,
): Record<string, string | null> {
  return Object.fromEntries(
    Array.from(paths, (path) => [path, tree.read(path, 'utf8')]),
  );
}

void test.each(
  [
    {
      title: 'an import with its uses',
      path: 'apps/search/src/topic.ts',
      before: `import type { QueryFormat } from '@capricious/collections';

export const topic: QueryFormat<string> = open();
export class Topic implements QueryFormat<string> {}
`,
      after: `import type { RowFormat } from '@capricious/collections';

export const topic: RowFormat<string> = open();
export class Topic implements RowFormat<string> {}
`,
      steps: [
        `1 imports RowFormat from '@capricious/collections' in place of QueryFormat, and renames its 2 uses in the file`,
      ],
    },
    {
      title: 'an import with an alias, which stays',
      path: 'apps/search/src/topic.ts',
      before: `import { TextQuery, type QueryFormat as Format } from '@capricious/collections';

export const topic: Format<string> = new TextQuery();
`,
      after: `import { TextQuery, type RowFormat as Format } from '@capricious/collections';

export const topic: Format<string> = new TextQuery();
`,
      steps: [
        `1 imports RowFormat as Format from '@capricious/collections' in place of QueryFormat`,
      ],
    },
    {
      title: 'an import whose alias is the new name',
      path: 'apps/search/src/topic.ts',
      before: `import type { QueryFormat as RowFormat } from '@capricious/collections';
export type Format = RowFormat<string>;
`,
      after: `import type { RowFormat } from '@capricious/collections';
export type Format = RowFormat<string>;
`,
      steps: [
        `1 imports RowFormat from '@capricious/collections' in place of QueryFormat`,
      ],
    },
    {
      title:
        'an import in a file with a RowFormat of its own, whose uses keep the old name',
      path: 'apps/search/src/topic.ts',
      before: `import type { QueryFormat } from '@capricious/collections';

export type RowFormat = 'csv' | 'json';
export const topic: QueryFormat<string> = open();
`,
      after: `import type { RowFormat as QueryFormat } from '@capricious/collections';

export type RowFormat = 'csv' | 'json';
export const topic: QueryFormat<string> = open();
`,
      steps: [
        `1 imports RowFormat of '@capricious/collections' as QueryFormat, since the file names RowFormat already`,
      ],
    },
    {
      title: 'a re-export, which keeps the name that the file exports',
      path: 'apps/search/src/index.ts',
      before: `export type { QueryFormat } from '@capricious/collections';
export type { QueryFormat as Format } from '@capricious/collections';
`,
      after: `export type { RowFormat as QueryFormat } from '@capricious/collections';
export type { RowFormat as Format } from '@capricious/collections';
`,
      steps: [
        `1 re-exports RowFormat of '@capricious/collections' as QueryFormat, the name the file exported`,
        `2 re-exports RowFormat of '@capricious/collections' as Format, the name the file exported`,
      ],
    },
    {
      title: 'each read through a namespace and through a type import()',
      path: 'apps/search/src/topic.ts',
      before: `import type * as collections from '@capricious/collections';

export const topic: collections.QueryFormat<string> = open();
export type Format = import('@capricious/collections').QueryFormat<string>;
`,
      after: `import type * as collections from '@capricious/collections';

export const topic: collections.RowFormat<string> = open();
export type Format = import('@capricious/collections').RowFormat<string>;
`,
      steps: [
        `3 reads RowFormat of '@capricious/collections' in place of QueryFormat`,
        `4 reads RowFormat of '@capricious/collections' in place of QueryFormat`,
      ],
    },
    {
      title: 'an augmentation of the module',
      path: 'apps/search/src/topic.ts',
      before: `import type { Topics } from '@capricious/collections';

declare module '@capricious/collections' {
  interface QueryFormat<T> { topics: Topics<T> }
}
`,
      after: `import type { Topics } from '@capricious/collections';

declare module '@capricious/collections' {
  interface RowFormat<T> { topics: Topics<T> }
}
`,
      steps: [
        `4 declares RowFormat of '@capricious/collections' in place of QueryFormat`,
      ],
    },
    {
      title: 'the JSDoc type of a .js file',
      path: 'apps/search/src/topic.js',
      before: `/** @import { QueryFormat } from '@capricious/collections' */

/** @type {QueryFormat<string>} */
export const topic = open();
`,
      after: `/** @import { RowFormat } from '@capricious/collections' */

/** @type {RowFormat<string>} */
export const topic = open();
`,
      steps: [
        `1 imports RowFormat from '@capricious/collections' in place of QueryFormat, and renames its 1 use in the file`,
      ],
    },
    {
      title: 'the JSDoc type import() of an .mjs file',
      path: 'apps/search/scripts/topic.mjs',
      before: `/** @type {import('@capricious/collections').QueryFormat<string>} */
export const topic = open();
`,
      after: `/** @type {import('@capricious/collections').RowFormat<string>} */
export const topic = open();
`,
      steps: [
        `1 reads RowFormat of '@capricious/collections' in place of QueryFormat`,
      ],
    },
  ],
  ({ title, path, before, after, steps }) =>
    test(`renames ${title}, and a second run changes nothing`, async () => {
      const tree = generatorTree();
      tree.write(path, before);

      const { nextSteps } = await renameQueryFormatToRowFormat(tree);

      assert.equal(tree.read(path, 'utf8'), after);
      assert.deepEqual(
        nextSteps,
        steps.map((step) => `${prefix} ${path}:${step}`),
      );

      const { nextSteps: again } = await renameQueryFormatToRowFormat(tree);

      assert.equal(tree.read(path, 'utf8'), after);
      assert.deepEqual(again, []);
    }),
);

void test.each(
  [
    {
      title: 'a re-export of every name',
      text: `export * from '@capricious/collections';
`,
      step: `1 re-exports every name of '@capricious/collections', which no longer exports QueryFormat, so it stays; where a module takes an old name from this file, take RowFormat in place of QueryFormat by hand.`,
    },
    {
      title: 'a require() in a TypeScript file',
      text: `const { QueryFormat } = require('@capricious/collections');
`,
      step: `1 loads '@capricious/collections' with a require() that the rename cannot follow, so it stays; where an old name is read from its value, read RowFormat in place of QueryFormat by hand.`,
    },
    {
      title: 'a read through a cast',
      text: `import * as collections from '@capricious/collections';
export const format = (collections as any).QueryFormat;
`,
      step: `2 reads '@capricious/collections' through a cast, which hides its names from the rename, so it stays; where an old name is read through it, read RowFormat in place of QueryFormat by hand.`,
    },
    {
      title: 'a read by a computed key',
      text: `import * as collections from '@capricious/collections';
const key = 'QueryFormat';
export const format = collections[key];
`,
      step: `3 reads '@capricious/collections' by a key that is no plain name, so it stays; where the key is an old name, read RowFormat in place of QueryFormat by hand.`,
    },
    {
      title: 'the module as an argument',
      text: `import * as collections from '@capricious/collections';
spyOn(collections, 'QueryFormat');
`,
      step: `2 exports or passes on the whole of '@capricious/collections', so it stays; where the code that takes it reads an old name, read RowFormat in place of QueryFormat by hand.`,
    },
    {
      title: 'the name of the module that a mock takes',
      text: `mock.module('@capricious/collections', { namedExports: { QueryFormat: class {} } });
`,
      step: `1 names '@capricious/collections' in a string, so it stays; where the code around it has an old name, write RowFormat in place of QueryFormat by hand.`,
    },
    {
      title: 'code in a string',
      text: `export const code = "import type { QueryFormat } from '@capricious/collections';";
`,
      step: `1 has a text or a comment that names '@capricious/collections' with QueryFormat, so it stays; where it means an export of the module, write RowFormat in place of QueryFormat by hand.`,
    },
    {
      title: 'an augmentation in a file that has the new name',
      text: `import type { RowFormat } from '@capricious/collections';
declare module '@capricious/collections' {
  interface QueryFormat<T> { next: RowFormat<T> }
}
`,
      step: `2 has a declare module of '@capricious/collections', or an import or a re-export of it inside a block, so it stays; where an old name is in it, write RowFormat in place of QueryFormat by hand.`,
    },
    {
      title: 'a reference directive',
      text: `/// <reference types="@capricious/collections" />
`,
      step: `1 loads the types of '@capricious/collections' with a reference directive, so it stays; where an old name is read through them, read RowFormat in place of QueryFormat by hand.`,
    },
  ],
  ({ title, text, step }) =>
    test(`${title} stays, with the step to take by hand`, async () => {
      const tree = generatorTree();
      const path = 'apps/search/src/topic.ts';
      tree.write(path, text);

      const { nextSteps } = await renameQueryFormatToRowFormat(tree);

      assert.equal(tree.read(path, 'utf8'), text);
      assert.deepEqual(nextSteps, [`${prefix} ${path}:${step}`]);
    }),
);

test('the renames come before the places that stay, and those before the pins, each with its line before the migration', async () => {
  const tree = generatorTree();
  const files = {
    'apps/search/package.json': manifestText('@acme/search', {
      dependencies: { '@capricious/collections': old },
    }),
    'apps/search/src/first.ts': `export * from '@capricious/collections';
import type {
  QueryFormat,
} from '@capricious/collections';
`,
    'apps/search/src/second.ts': `import type { QueryFormat } from '@capricious/collections';
export type Format = QueryFormat<string>;
`,
  };
  for (const [path, text] of Object.entries(files)) tree.write(path, text);

  const { nextSteps } = await renameQueryFormatToRowFormat(tree);

  assert.deepEqual(nextSteps, [
    `${prefix} apps/search/src/first.ts:3 imports RowFormat from '@capricious/collections' in place of QueryFormat`,
    `${prefix} apps/search/src/second.ts:1 imports RowFormat from '@capricious/collections' in place of QueryFormat, and renames its 1 use in the file`,
    `${prefix} apps/search/src/first.ts:1 re-exports every name of '@capricious/collections', which no longer exports QueryFormat, so it stays; where a module takes an old name from this file, take RowFormat in place of QueryFormat by hand.`,
    `${prefix} apps/search/package.json @capricious/collections ${old} -> ${ROW_FORMAT_RELEASE}; run npm install`,
  ]);
});

test('a host without @capricious/collections, with a QueryFormat of another module and one under dist, stays byte for byte, with no next step', async () => {
  const tree = generatorTree();
  const files = {
    'package.json': manifestText('@acme/source', {
      dependencies: { '@zukhruf/evals': '^0.8.827' },
    }),
    'apps/search/src/ranking.ts': `import type {QueryFormat} from "@zukhruf/evals/ranking"
export type Topic = QueryFormat<string>
`,
    'apps/search/src/other.ts': `import { QueryFormat } from '@acme/collections';
export const format = new QueryFormat( );
`,
    'apps/search/dist/topic.js': `/** @import { QueryFormat } from '@capricious/collections' */
`,
    'apps/search/dist/package.json': manifestText('@acme/search', {
      dependencies: { '@capricious/collections': old },
    }),
  };
  for (const [path, text] of Object.entries(files)) tree.write(path, text);
  const before = changes(tree);

  const { nextSteps } = await renameQueryFormatToRowFormat(tree);

  assert.deepEqual(changes(tree), before);
  assert.deepEqual(nextSteps, []);
});

void test.each(
  [
    {
      title: 'an exact pin rises as an exact version',
      before: { dependencies: { '@capricious/assessor': '0.1.104' } },
      after: { dependencies: { '@capricious/assessor': ROW_FORMAT_RELEASE } },
      steps: [
        `@capricious/assessor 0.1.104 -> ${ROW_FORMAT_RELEASE}; run npm install`,
      ],
    },
    {
      title: 'a caret pin rises with its caret, and a tilde pin with its tilde',
      before: {
        devDependencies: {
          '@capricious/cli': '^0.1.90',
          '@capricious/run': '~0.1.104',
        },
      },
      after: {
        devDependencies: {
          '@capricious/cli': `^${ROW_FORMAT_RELEASE}`,
          '@capricious/run': `~${ROW_FORMAT_RELEASE}`,
        },
      },
      steps: [
        `@capricious/cli ^0.1.90 -> ^${ROW_FORMAT_RELEASE}; run npm install`,
        `@capricious/run ~0.1.104 -> ~${ROW_FORMAT_RELEASE}; run npm install`,
      ],
    },
    {
      title:
        'a pin at the release, one above it and one of another scope stay, with no next step',
      before: {
        dependencies: {
          '@acme/collections': old,
          '@capricious/cli': ROW_FORMAT_RELEASE,
          '@capricious/collections': `^${ROW_FORMAT_RELEASE}`,
          '@capricious/run': newer,
        },
      },
      after: {
        dependencies: {
          '@acme/collections': old,
          '@capricious/cli': ROW_FORMAT_RELEASE,
          '@capricious/collections': `^${ROW_FORMAT_RELEASE}`,
          '@capricious/run': newer,
        },
      },
      steps: [],
    },
  ],
  ({ title, before, after, steps }) =>
    test(`${title}, in the root and in a project, and a second run changes nothing`, async () => {
      const tree = generatorTree();
      tree.write('package.json', manifestText('@acme/source', before));
      tree.write(
        'apps/search/package.json',
        manifestText('@acme/search', before),
      );

      const { nextSteps } = await renameQueryFormatToRowFormat(tree);

      const written = {
        'package.json': manifestText('@acme/source', after),
        'apps/search/package.json': manifestText('@acme/search', after),
      };
      assert.deepEqual(texts(tree, Object.keys(written)), written);
      assert.deepEqual(
        nextSteps,
        ['apps/search/package.json', 'package.json'].flatMap((path) =>
          steps.map((step) => `${prefix} ${path} ${step}`),
        ),
      );

      const { nextSteps: again } = await renameQueryFormatToRowFormat(tree);

      assert.deepEqual(texts(tree, Object.keys(written)), written);
      assert.deepEqual(again, []);
    }),
);

void test.each(
  [
    ...['>=0.1.0', '0.1.x', 'latest', 'workspace:*'].map((range) => ({
      title: `${range} in dependencies`,
      pins: { dependencies: { '@capricious/cli': range } },
      steps: [
        `dependencies @capricious/cli ${range} does not require ${ROW_FORMAT_RELEASE} or a newer release, so it stays; move it there by hand.`,
      ],
    })),
    {
      title: 'a peer version below the release',
      pins: { peerDependencies: { '@capricious/cli': '0.1.104' } },
      steps: [
        `peerDependencies @capricious/cli 0.1.104 does not admit ${ROW_FORMAT_RELEASE}, so it stays; widen it by hand.`,
      ],
    },
    {
      title: 'a peer range that admits the release',
      pins: { peerDependencies: { '@capricious/cli': '^0.1.90' } },
      steps: [],
    },
  ],
  ({ title, pins, steps }) =>
    test(`${title} stays, with ${steps.length === 0 ? 'no next step' : 'the step to take by hand'}`, async () => {
      const tree = generatorTree();
      const manifest = 'apps/search/package.json';
      const text = manifestText('@acme/search', pins);
      tree.write(manifest, text);

      const { nextSteps } = await renameQueryFormatToRowFormat(tree);

      assert.equal(tree.read(manifest, 'utf8'), text);
      assert.deepEqual(
        nextSteps,
        steps.map((step) => `${prefix} ${manifest} ${step}`),
      );
    }),
);

test('the range of a package that the workspace holds itself stays, with no next step', async () => {
  const tree = generatorTree();
  writeJson(tree, 'packages/collections/package.json', {
    name: '@capricious/collections',
    version: '0.1.0',
  });
  writeJson(tree, 'packages/collections/project.json', { name: 'collections' });
  const manifest = 'packages/cli/package.json';
  const text = manifestText('@capricious/cli', {
    dependencies: { '@capricious/collections': '^0.1.0' },
  });
  tree.write(manifest, text);

  const { nextSteps } = await renameQueryFormatToRowFormat(tree);

  assert.equal(tree.read(manifest, 'utf8'), text);
  assert.deepEqual(nextSteps, []);
});
