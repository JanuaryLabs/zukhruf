import assert from 'node:assert/strict';

import * as ts from 'typescript';

import { test } from '@zukhruf/parameterized-test';

import { freeName, identifierNames } from './free-name.ts';

function parse(path: string, code: string): ts.SourceFile {
  return ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true);
}

void test.each(
  [
    {
      title: 'a name that nothing takes stays',
      name: 'Layout',
      taken: ['Row', 'AcmeLayout'],
      free: 'Layout',
    },
    {
      title: 'a taken name goes after the prefix',
      name: 'Layout',
      taken: ['Layout'],
      free: 'AcmeLayout',
    },
    {
      title: 'an alias that is taken too gets 2',
      name: 'Layout',
      taken: ['Layout', 'AcmeLayout'],
      free: 'AcmeLayout2',
    },
    {
      title: 'an alias whose 2 is taken gets 3',
      name: 'Layout',
      taken: ['Layout', 'AcmeLayout', 'AcmeLayout2'],
      free: 'AcmeLayout3',
    },
    {
      title: 'the alias of a name with a small first letter has one too',
      name: 'open',
      taken: ['open'],
      free: 'acmeOpen',
    },
    {
      title: 'an alias with a small first letter that is taken gets 2',
      name: 'open',
      taken: ['open', 'acmeOpen'],
      free: 'acmeOpen2',
    },
  ],
  ({ title, name, taken, free }) =>
    test(title, () => {
      assert.equal(freeName(name, 'Acme', new Set(taken)), free);
    }),
);

void test.each(
  [
    { what: 'a named import', code: `import { Layout } from './own.ts';` },
    { what: 'a default import', code: `import Layout from './own.ts';` },
    { what: 'a namespace import', code: `import * as Layout from './own.ts';` },
    {
      what: 'the alias of an import',
      code: `import { Row as Layout } from './own.ts';`,
    },
    { what: 'a local', code: `function f() { const Layout = 1; }` },
    { what: 'a parameter', code: `const f = (Layout: number) => 1;` },
    { what: 'a function', code: `function Layout() {}` },
    { what: 'a class', code: `class Layout {}` },
    { what: 'a type alias', code: `type Layout = string;` },
    { what: 'an interface', code: `interface Layout {}` },
    { what: 'an enum', code: `enum Layout {}` },
    { what: 'a namespace', code: `namespace Layout {}` },
    { what: 'a type parameter', code: `const f = <Layout>() => 1;` },
    { what: 'a destructured name', code: `const { row: Layout } = rows;` },
    { what: 'a label', code: `Layout: for (;;) {}` },
    { what: 'a property', code: `const rows = { Layout: 1 };` },
    { what: 'a read of a property', code: `rows.Layout;` },
    { what: 'a read of a global value', code: `Layout;` },
    { what: 'a read of a global type', code: `let row: Layout;` },
  ],
  ({ what, code }) =>
    test(`the name of ${what} is an identifier of the file`, () => {
      const names = identifierNames(parse('store.ts', code));

      assert.equal(names.has('Layout'), true);
    }),
);

void test.each(
  [
    { what: 'a string', code: `const row = 'Layout';` },
    { what: 'a comment', code: `// Layout\nconst row = 1;` },
    { what: 'a longer name', code: `const LayoutRow = 1;` },
  ],
  ({ what, code }) =>
    test(`the text of ${what} is no identifier of the file`, () => {
      const names = identifierNames(parse('store.ts', code));

      assert.equal(names.has('Layout'), false);
    }),
);

void test.each(
  [
    {
      tag: '@typedef',
      code: `/** @typedef {{ row: number }} Layout */\nexport const row = 1;`,
    },
    {
      tag: '@typedef after the last statement',
      code: `export const row = 1;\n/** @typedef {{ row: number }} Layout */`,
    },
    {
      tag: '@typedef before another comment of the same statement',
      code: `/** @typedef {{ row: number }} Layout */\n/** The row. */\nexport const row = 1;`,
    },
    {
      tag: '@callback',
      code: `/**\n * @callback Layout\n * @param {number} row\n * @returns {number}\n */\nexport const row = 1;`,
    },
    {
      tag: '@template',
      code: `/**\n * @template Layout\n * @param {Layout} row\n */\nexport const first = (row) => row;`,
    },
    {
      tag: '@template inside a function',
      code: `export function first() {\n  /** @template Row, Layout */\n  function inner() {}\n}`,
    },
    {
      tag: '@import',
      code: `/** @import { Layout } from './own.ts' */\nexport const row = 1;`,
    },
    {
      tag: '@import with an alias',
      code: `/** @import { Row as Layout } from './own.ts' */\nexport const row = 1;`,
    },
    {
      tag: '@import of a default',
      code: `/** @import Layout from './own.ts' */\nexport const row = 1;`,
    },
    {
      tag: '@import of a namespace',
      code: `/** @import * as Layout from './own.ts' */\nexport const row = 1;`,
    },
    {
      tag: '@type',
      code: `/** @type {Layout} */\nexport const row = 1;`,
    },
    {
      tag: '@param',
      code: `/** @param {Layout} row */\nexport const first = (row) => row;`,
    },
    {
      tag: '@returns',
      code: `/** @returns {Promise<Layout>} */\nexport const first = async () => 1;`,
    },
  ].flatMap((each) => [
    { ...each, path: 'store.js', taken: true },
    { ...each, path: 'store.ts', taken: false },
  ]),
  ({ tag, code, path, taken }) =>
    test(`the name of a JSDoc ${tag} is ${taken ? 'a' : 'no'} name of ${path}`, () => {
      const names = identifierNames(parse(path, code));

      assert.equal(names.has('Layout'), taken);
    }),
);
