import assert from 'node:assert/strict';

import * as ts from 'typescript';

import { test } from '@zukhruf/parameterized-test';

import {
  exportedName,
  quoted,
  readDeclaration,
  unfollowedUses,
} from './module-uses.ts';

function parse(code: string, path = 'store.ts'): ts.SourceFile {
  return ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true);
}

/** The unfollowed uses of `modules` in `code`, with the text of a string in place of its node. */
function usesIn(code: string, modules: readonly string[], path?: string) {
  return unfollowedUses(parse(code, path), new Set(modules)).map((use) => {
    if (use.kind !== 'string') return use;
    const { node, ...rest } = use;
    return { ...rest, text: node.getText() };
  });
}

void test.each(
  [
    {
      title: 'an import() of the module',
      code: `const sql = await import('@acme/sql');
`,
      uses: [{ kind: 'import-call', at: `import('@acme/sql')` }],
    },
    {
      title:
        'a namespace import, and each value and type read through it with its name',
      code: `import * as sql from '@acme/sql';
export const source = new sql.Source(sql.defaults.port);
export type Row = sql.Row;
`,
      uses: [
        { kind: 'namespace-import', at: 'import * as sql' },
        { kind: 'namespace-read', at: 'sql.Source', name: 'Source' },
        { kind: 'namespace-read', at: 'sql.defaults', name: 'defaults' },
        { kind: 'namespace-read', at: 'sql.Row', name: 'Row' },
      ],
    },
    {
      title: 'an export * and an export * as',
      code: `export * from '@acme/sql';
export * as sql from '@acme/sql';
`,
      uses: [
        { kind: 'export-star', at: 'export * from' },
        { kind: 'export-star', at: 'export * as' },
      ],
    },
    {
      title: 'a type import() of the module itself',
      code: `export type Sql = typeof import('@acme/sql');
`,
      uses: [{ kind: 'import-type', at: 'typeof import(' }],
    },
    {
      title:
        'a type import() of an export, with the first name after the module',
      code: `export type Port = import('@acme/sql').Options.Port;
`,
      uses: [
        {
          kind: 'import-type-read',
          at: `import('@acme/sql')`,
          name: 'Options',
        },
      ],
    },
    {
      title:
        'a type import() among the type arguments of a type import(), of the module or of another one',
      code: `export type Rows = import('@acme/other').List<import('@acme/sql').Row>;
export type Pages = import('@acme/sql').Page<import('@acme/sql').Cell>;
`,
      uses: [
        {
          kind: 'import-type-read',
          at: `import('@acme/sql').Row`,
          name: 'Row',
        },
        {
          kind: 'import-type-read',
          at: `import('@acme/sql').Page`,
          name: 'Page',
        },
        {
          kind: 'import-type-read',
          at: `import('@acme/sql').Cell`,
          name: 'Cell',
        },
      ],
    },
    {
      title: 'the path in a string and in a part of a template',
      code: `export const entry = import.meta.resolve('@acme/sql');
export const code = \`import { \${entry} } from '@acme/sql';\`;
`,
      uses: [
        { kind: 'string', at: `'@acme/sql')`, text: `'@acme/sql'` },
        { kind: 'string', at: '} } from', text: `} } from '@acme/sql';\`` },
      ],
    },
    {
      title:
        'an import and a re-export in a declare module block, with the names the module gives them',
      code: `declare module '@acme/app' {
  import { Row as Line, type Page } from '@acme/sql';
  export { Source as Origin } from '@acme/sql';
}
`,
      uses: [
        {
          kind: 'nested-declaration',
          at: 'import { Row',
          names: ['Row', 'Page'],
        },
        {
          kind: 'nested-declaration',
          at: 'export { Source',
          names: ['Source'],
        },
      ],
    },
    {
      title:
        'a namespace import in a declare module block, and a read through it',
      code: `declare module '@acme/app' {
  import * as sql from '@acme/sql';
  export const row: sql.Row;
}
`,
      uses: [
        { kind: 'namespace-import', at: 'import * as sql' },
        { kind: 'namespace-read', at: 'sql.Row', name: 'Row' },
      ],
    },
    {
      title: 'a reference directive for the types of the module',
      code: `/// <reference types="node" />
/// <reference types="@acme/sql" />
export const port = 1;
`,
      uses: [{ kind: 'types-reference', at: '@acme/sql' }],
    },
    {
      title:
        'a JSDoc @import, in a comment that is not the last one above its statement',
      code: `/** @import { Row as Line, Page } from '@acme/sql' */
/** The port. */
export const port = 1;
`,
      uses: [{ kind: 'jsdoc-import', at: '@import', names: ['Row', 'Page'] }],
    },
    {
      title:
        'a JSDoc @import of the namespace, and a JSDoc type read through it',
      code: `/** @import * as sql from '@acme/sql' */

/** @param {sql.Row} row */
export function read(row) {}
`,
      uses: [
        { kind: 'namespace-import', at: '@import' },
        { kind: 'namespace-read', at: 'sql.Row', name: 'Row' },
      ],
    },
    {
      title:
        'a JSDoc type import(), once where one comment stands before two nodes, and at the end of the file',
      code: `/** @type {import('@acme/sql').Row} */
row => row;
/** @typedef {import('@acme/sql')} Sql */
`,
      uses: [
        {
          kind: 'import-type-read',
          at: `import('@acme/sql').Row`,
          name: 'Row',
        },
        { kind: 'import-type', at: `import('@acme/sql')} Sql` },
      ],
    },
    {
      title:
        'a namespace import in a declare module block, beside a block that binds its name to another module',
      code: `declare module '@acme/app' {
  import * as sql from '@acme/sql';
}
declare module '@acme/web' {
  import * as sql from '@acme/other';
  export const row: sql.Row;
}
`,
      uses: [{ kind: 'namespace-import', at: 'import * as sql' }],
    },
    {
      title:
        'the path as a type argument of a type import() of the module, beside that import()',
      code: `export type Entry = import('@acme/sql').Entry<'@acme/sql'>;
`,
      uses: [
        {
          kind: 'import-type-read',
          at: `import('@acme/sql')`,
          name: 'Entry',
        },
        { kind: 'string', at: `'@acme/sql'>`, text: `'@acme/sql'` },
      ],
    },
    {
      title: 'the path as a string type in JSDoc',
      code: `/** @type {'@acme/sql'} */
export const entry = load();
`,
      uses: [{ kind: 'string', at: `'@acme/sql'`, text: `'@acme/sql'` }],
    },
    {
      title: 'an import() of the module, once with its path in its options too',
      code: `const sql = await import('@acme/sql', { with: { from: '@acme/sql' } });
`,
      uses: [{ kind: 'import-call', at: `import('@acme/sql'` }],
    },
    {
      title:
        'an export * of the module, once with its path in an attribute too',
      code: `export * from '@acme/sql' with { from: '@acme/sql' };
`,
      uses: [{ kind: 'export-star', at: 'export * from' }],
    },
    {
      title:
        'an export * of the module, once with its path as the quoted name too',
      code: `export * as '@acme/sql' from '@acme/sql';
`,
      uses: [{ kind: 'export-star', at: 'export * as' }],
    },
    {
      title:
        'the path in the options of an import(), an attribute and a quoted export name that belong to no declaration of the module',
      code: `const app = await import('@acme/app', { with: { from: '@acme/sql' } });
import web from '@acme/web' with { from: '@acme/sql', to: 'web' };
export { app as '@acme/sql', web };
`,
      uses: [
        { kind: 'string', at: `'@acme/sql' } });`, text: `'@acme/sql'` },
        { kind: 'string', at: `'@acme/sql', to`, text: `'@acme/sql'` },
        { kind: 'string', at: `'@acme/sql', web`, text: `'@acme/sql'` },
      ],
    },
  ],
  ({ title, code, uses }) =>
    test(`${title}, is a use that a rewrite of the imports cannot follow`, () => {
      const found = usesIn(code, ['@acme/sql']);

      assert.deepEqual(
        found,
        uses.map(({ at, ...use }) => ({
          ...use,
          module: '@acme/sql',
          start: code.indexOf(at),
        })),
      );
    }),
);

void test.each(
  [
    {
      title: 'a declare module block',
      code: `import * as sql from '@acme/sql';
export const source = new sql.Source();
declare module '@acme/app' {
  import * as sql from '@acme/pg';
  export const row: sql.Row;
}
`,
      nested: "import * as sql from '@acme/pg'",
      reads: [
        { module: '@acme/sql', at: 'sql.Source', name: 'Source' },
        { module: '@acme/pg', at: 'sql.Row', name: 'Row' },
      ],
    },
    {
      title: 'a JSDoc @import',
      code: `import * as sql from '@acme/sql';
export const source = new sql.Source();
/** @import * as sql from '@acme/pg' */
export const port = 1;
`,
      nested: '@import',
      reads: [{ module: '@acme/sql', at: 'sql.Source', name: 'Source' }],
    },
  ],
  ({ title, code, nested, reads }) =>
    test(`a read through a namespace import of the file is a use of its module, also where ${title} binds the same name to another module`, () => {
      const found = usesIn(code, ['@acme/sql', '@acme/pg']);

      assert.deepEqual(
        found.toSorted((one, other) => one.start - other.start),
        [
          { kind: 'namespace-import', module: '@acme/sql', start: 0 },
          {
            kind: 'namespace-import',
            module: '@acme/pg',
            start: code.indexOf(nested),
          },
          ...reads.map(({ module, at, name }) => ({
            kind: 'namespace-read',
            module,
            start: code.indexOf(at),
            name,
          })),
        ].toSorted((one, other) => one.start - other.start),
      );
    }),
);

test('the path in the text of a JSX element is a string use, which starts at the text', () => {
  const code = `export const name = <code> @acme/sql </code>;`;

  const found = usesIn(code, ['@acme/sql'], 'name.tsx');

  assert.deepEqual(found, [
    {
      kind: 'string',
      module: '@acme/sql',
      start: code.indexOf('@acme/sql'),
      text: '@acme/sql ',
    },
  ]);
});

test('the uses of two modules come in the order of the file, each with its module, and a string that names both is a use of each', () => {
  const code = `import * as pg from '@acme/sql/pg';
import * as sql from '@acme/sql/core';
export const loads = [import('@acme/sql/core'), pg.connect, sql.open];
export const note = '@acme/sql/core and @acme/sql/pg';
`;

  const found = usesIn(code, ['@acme/sql/pg', '@acme/sql/core']);

  const pg = '@acme/sql/pg';
  const core = '@acme/sql/core';
  const note = `'@acme/sql/core and @acme/sql/pg'`;
  assert.deepEqual(found, [
    { kind: 'namespace-import', module: pg, start: 0 },
    {
      kind: 'namespace-import',
      module: core,
      start: code.indexOf('import * as sql'),
    },
    { kind: 'import-call', module: core, start: code.indexOf('import(') },
    {
      kind: 'namespace-read',
      module: pg,
      start: code.indexOf('pg.connect'),
      name: 'connect',
    },
    {
      kind: 'namespace-read',
      module: core,
      start: code.indexOf('sql.open'),
      name: 'open',
    },
    { kind: 'string', module: pg, start: code.indexOf(note), text: note },
    { kind: 'string', module: core, start: code.indexOf(note), text: note },
  ]);
});

test('a file whose imports a rewrite can follow, or that uses a module of a longer name, has no such use', () => {
  const code = `/// <reference types="@acme/sql-native" />
/** @import { Row } from '@acme/sql-native' */
import sql, { type Page, Source } from '@acme/sql';
import '@acme/sql';
import * as native from '@acme/sql-native';
import { Cell } from '@acme/sql' with { from: '@acme/sql' };
export { Row as '@acme/sql' } from '@acme/sql';
export { Source as Origin } from '@acme/sql';
export * from '@acme/sql-native';
declare module '@acme/app' {
  import { Row } from '@acme/sql-native';
}
export type Cell = import('@acme/sql-native').Cell;
export const loads = [import('@acme/sql-native'), native.open, sql.open];
export const entry = '@acme/sql-native';
`;

  const found = usesIn(code, ['@acme/sql']);

  assert.deepEqual(found, []);
});

void test.each(
  [
    {
      code: `import base, { Source as Origin, Row } from '@acme/sql';`,
      declaration: {
        form: 'import',
        module: '@acme/sql',
        typeOnly: false,
        names: ['Source', 'Row'],
        last: 'Row',
      },
    },
    {
      code: `import type { Row } from '@acme/sql';`,
      declaration: {
        form: 'import',
        module: '@acme/sql',
        typeOnly: true,
        names: ['Row'],
        last: 'Row',
      },
    },
    {
      code: `export { Row, Source as Origin } from '@acme/sql';`,
      declaration: {
        form: 'export',
        module: '@acme/sql',
        typeOnly: false,
        names: ['Row', 'Source'],
        last: 'Source as Origin',
      },
    },
    {
      code: `export type { Row } from '@acme/sql';`,
      declaration: {
        form: 'export',
        module: '@acme/sql',
        typeOnly: true,
        names: ['Row'],
        last: 'Row',
      },
    },
    { code: `import {} from '@acme/sql';`, declaration: undefined },
    { code: `export {} from '@acme/sql';`, declaration: undefined },
    { code: `import * as sql from '@acme/sql';`, declaration: undefined },
    { code: `import '@acme/sql';`, declaration: undefined },
    { code: `export * from '@acme/sql';`, declaration: undefined },
    { code: `export { Row };`, declaration: undefined },
    { code: `const row = 1;`, declaration: undefined },
  ],
  ({ code, declaration }) =>
    test(`${code} reads as ${declaration === undefined ? 'no declaration of names' : `an ${declaration.form} of ${declaration.names.join(' and ')}`}`, () => {
      const source = parse(code);

      const found = source.statements.map(readDeclaration);

      assert.deepEqual(
        found.map(
          (each) =>
            each && {
              form: each.form,
              module: each.module.text,
              typeOnly: each.typeOnly,
              names: [...each.elements].map(exportedName),
              last: each.last.getText(source),
            },
        ),
        [declaration],
      );
    }),
);

void test.each(
  [
    { code: `import { Row } from '@acme/sql';`, text: `'@acme/pg'` },
    { code: `import { Row } from "@acme/sql";`, text: `"@acme/pg"` },
  ],
  ({ code, text }) =>
    test(`the text of another module takes the quotes of ${code}`, () => {
      const modules = parse(code).statements.flatMap(
        (statement) => readDeclaration(statement)?.module ?? [],
      );

      assert.deepEqual(
        modules.map((module) => quoted(module, '@acme/pg')),
        [text],
      );
    }),
);
