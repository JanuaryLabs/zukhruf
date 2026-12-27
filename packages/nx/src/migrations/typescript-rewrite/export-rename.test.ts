import assert from 'node:assert/strict';

import { ChangeType, applyChangesToString } from '@nx/devkit';
import * as ts from 'typescript';

import { test } from '@zukhruf/parameterized-test';

import { ExportRename, type Place } from './export-rename.ts';

type Names = readonly (readonly [string, string])[];

const layoutToFrame: Names = [['Layout', 'Frame']];

/** What the rename of `Layout` to `Frame` of @acme/rows, or of `names`, does to a file. */
function renameIn(code: string, path = 'store.ts', names = layoutToFrame) {
  const rename = new ExportRename({
    module: '@acme/rows',
    names: new Map(names),
  });
  const result = rename.in(
    ts.createSourceFile(path, code, ts.ScriptTarget.Latest),
  );
  const at = ({ start, end }: Place) => code.slice(start, end);
  return {
    text: applyChangesToString(code, result.changes()),
    renamed: result.renamed.map((fact) => ({
      form: fact.form,
      ...('specifier' in fact && { specifier: at(fact.specifier) }),
      ...('uses' in fact && { uses: fact.uses.map(at) }),
    })),
    unfollowed: result.unfollowed.map(({ kind, ...place }) => ({
      kind,
      at: at(place),
    })),
  };
}

function syntaxErrors(code: string, path: string): number[] {
  const options = {
    allowJs: true,
    jsx: ts.JsxEmit.Preserve,
    noLib: true,
    noResolve: true,
    types: [],
  };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (name) =>
    name === path
      ? ts.createSourceFile(name, code, ts.ScriptTarget.Latest)
      : undefined;
  return ts
    .createProgram([path], options, host)
    .getSyntacticDiagnostics()
    .map((diagnostic) => diagnostic.code);
}

/** Checks that a second pass over the output edits nothing, and that the output has the syntax errors of the input and no other. */
function assertSettled(
  code: string,
  { text }: { readonly text: string },
  path = 'store.ts',
  names = layoutToFrame,
): void {
  assert.equal(renameIn(text, path, names).text, text);
  assert.deepEqual(syntaxErrors(text, path), syntaxErrors(code, path));
}

void test.each(
  [
    {
      title: 'an import and its uses as a value and as a type',
      code: `import { Layout } from '@acme/rows';
export const layout: Layout = new Layout();
`,
      text: `import { Frame } from '@acme/rows';
export const layout: Frame = new Frame();
`,
      renamed: [
        { form: 'import', specifier: 'Layout', uses: ['Layout', 'Layout'] },
      ],
    },
    {
      title: 'an import type',
      code: `import type { Layout } from '@acme/rows';
export type Row = Layout;
`,
      text: `import type { Frame } from '@acme/rows';
export type Row = Frame;
`,
      renamed: [{ form: 'import', specifier: 'Layout', uses: ['Layout'] }],
    },
    {
      title: 'an inline type beside another name',
      code: `import { type Layout, open } from '@acme/rows';
export const row = open<Layout>();
`,
      text: `import { type Frame, open } from '@acme/rows';
export const row = open<Frame>();
`,
      renamed: [{ form: 'import', specifier: 'type Layout', uses: ['Layout'] }],
    },
    {
      title: 'an import with an alias, whose uses stay',
      code: `import { Layout as Rows } from '@acme/rows';
new Rows();
`,
      text: `import { Frame as Rows } from '@acme/rows';
new Rows();
`,
      renamed: [{ form: 'aliased-import', specifier: 'Layout as Rows' }],
    },
    {
      title: 'an import whose alias is the new name',
      code: `import { type Layout as Frame } from '@acme/rows';
export type Row = Frame;
`,
      text: `import { type Frame } from '@acme/rows';
export type Row = Frame;
`,
      renamed: [{ form: 'aliased-import', specifier: 'type Layout as Frame' }],
    },
    {
      title: 'an import by a quoted name',
      code: `import { "Layout" as Rows } from '@acme/rows';
`,
      text: `import { "Frame" as Rows } from '@acme/rows';
`,
      renamed: [{ form: 'aliased-import', specifier: '"Layout" as Rows' }],
    },
    {
      title: 'a re-export, which keeps the name it exports',
      code: `export { Layout } from '@acme/rows';
`,
      text: `export { Frame as Layout } from '@acme/rows';
`,
      renamed: [{ form: 're-export', specifier: 'Layout' }],
    },
    {
      title: 'a re-export by a quoted name',
      code: `export { 'Layout' } from '@acme/rows';
`,
      text: `export { Frame as 'Layout' } from '@acme/rows';
`,
      renamed: [{ form: 're-export', specifier: `'Layout'` }],
    },
    {
      title: 'a re-export with an alias',
      code: `export type { Layout as Rows } from '@acme/rows';
`,
      text: `export type { Frame as Rows } from '@acme/rows';
`,
      renamed: [{ form: 're-export', specifier: 'Layout as Rows' }],
    },
    {
      title: 'a re-export whose alias is the new name',
      code: `export { Layout as Frame } from '@acme/rows';
`,
      text: `export { Frame } from '@acme/rows';
`,
      renamed: [{ form: 're-export', specifier: 'Layout as Frame' }],
    },
    {
      title: 'an import that the file exports again, under the name it had',
      code: `import { Layout } from '@acme/rows';
export { Layout };
export { Layout as Rows };
`,
      text: `import { Frame } from '@acme/rows';
export { Frame as Layout };
export { Frame as Rows };
`,
      renamed: [
        { form: 'import', specifier: 'Layout', uses: ['Layout', 'Layout'] },
      ],
    },
    {
      title: 'a shorthand property, which keeps its key',
      code: `import { Layout } from '@acme/rows';
export const rows = { Layout };
rows.Layout;
`,
      text: `import { Frame } from '@acme/rows';
export const rows = { Layout: Frame };
rows.Layout;
`,
      renamed: [{ form: 'import', specifier: 'Layout', uses: ['Layout'] }],
    },
    {
      title: 'the default of a destructured name, and not a key of that name',
      code: `import { Layout } from '@acme/rows';
const { row = Layout, Layout: other } = rows;
`,
      text: `import { Frame } from '@acme/rows';
const { row = Frame, Layout: other } = rows;
`,
      renamed: [{ form: 'import', specifier: 'Layout', uses: ['Layout'] }],
    },
    {
      title: 'an import, and not a parameter that shadows it',
      code: `import { Layout } from '@acme/rows';
new Layout();
export const first = (Layout: string) => Layout;
`,
      text: `import { Frame } from '@acme/rows';
new Frame();
export const first = (Layout: string) => Layout;
`,
      renamed: [{ form: 'import', specifier: 'Layout', uses: ['Layout'] }],
    },
    {
      title: 'an import, and not a type parameter that shadows it',
      code: `import type { Layout } from '@acme/rows';
export type Row = Layout;
export const first = <Layout>(row: Layout) => row;
`,
      text: `import type { Frame } from '@acme/rows';
export type Row = Frame;
export const first = <Layout>(row: Layout) => row;
`,
      renamed: [{ form: 'import', specifier: 'Layout', uses: ['Layout'] }],
    },
    {
      title: 'a member of the export as a value and as a type',
      code: `import { Layout } from '@acme/rows';
export const size: Layout.Size = Layout.size;
`,
      text: `import { Frame } from '@acme/rows';
export const size: Frame.Size = Frame.size;
`,
      renamed: [
        { form: 'import', specifier: 'Layout', uses: ['Layout', 'Layout'] },
      ],
    },
    {
      title: 'a JSX element, and not an attribute of that name',
      path: 'store.tsx',
      code: `import { Layout } from '@acme/rows';
export const rows = <Layout Layout={Layout}></Layout>;
`,
      text: `import { Frame } from '@acme/rows';
export const rows = <Frame Layout={Frame}></Frame>;
`,
      renamed: [
        {
          form: 'import',
          specifier: 'Layout',
          uses: ['Layout', 'Layout', 'Layout'],
        },
      ],
    },
    {
      title: 'an import, and not a string or a comment with the name',
      code: `import { Layout } from '@acme/rows';
// Layout
export const name = 'Layout';
`,
      text: `import { Frame } from '@acme/rows';
// Layout
export const name = 'Layout';
`,
      renamed: [{ form: 'import', specifier: 'Layout', uses: [] }],
    },
    {
      title: 'each JSDoc type of a JavaScript file',
      path: 'store.js',
      code: `import { Layout } from '@acme/rows';
/** The rows. */
/** @type {Layout} */
export const rows = open();
/**
 * @param {Layout} row
 * @returns {Promise<Layout>}
 */
export const first = async (row) => row;
`,
      text: `import { Frame } from '@acme/rows';
/** The rows. */
/** @type {Frame} */
export const rows = open();
/**
 * @param {Frame} row
 * @returns {Promise<Frame>}
 */
export const first = async (row) => row;
`,
      renamed: [
        {
          form: 'import',
          specifier: 'Layout',
          uses: ['Layout', 'Layout', 'Layout'],
        },
      ],
    },
    {
      title: 'a JSDoc @import',
      path: 'store.js',
      code: `/** @import { Layout } from '@acme/rows' */
/** @type {Layout} */
export const rows = open();
`,
      text: `/** @import { Frame } from '@acme/rows' */
/** @type {Frame} */
export const rows = open();
`,
      renamed: [{ form: 'import', specifier: 'Layout', uses: ['Layout'] }],
    },
    {
      title: 'an import() in a JSDoc @typedef, whose own name stays',
      path: 'store.js',
      code: `/** @typedef {import('@acme/rows').Layout} Layout */
/** @type {Layout} */
export const rows = open();
`,
      text: `/** @typedef {import('@acme/rows').Frame} Layout */
/** @type {Layout} */
export const rows = open();
`,
      renamed: [{ form: 'namespace-read', uses: ['Layout'] }],
    },
    {
      title: 'an import of an .mjs file',
      path: 'store.mjs',
      code: `import { Layout } from '@acme/rows';
new Layout();
`,
      text: `import { Frame } from '@acme/rows';
new Frame();
`,
      renamed: [{ form: 'import', specifier: 'Layout', uses: ['Layout'] }],
    },
    {
      title: 'a read through a namespace, and not through a parameter over it',
      code: `import * as rows from '@acme/rows';
export const layout: rows.Layout = new rows.Layout();
export const first = (rows: { Layout: string }) => rows.Layout;
`,
      text: `import * as rows from '@acme/rows';
export const layout: rows.Frame = new rows.Frame();
export const first = (rows: { Layout: string }) => rows.Layout;
`,
      renamed: [{ form: 'namespace-read', uses: ['Layout', 'Layout'] }],
    },
    {
      title: 'a read of a namespace by a quoted name',
      code: `import * as rows from '@acme/rows';
rows['Layout'];
`,
      text: `import * as rows from '@acme/rows';
rows['Frame'];
`,
      renamed: [{ form: 'namespace-read', uses: [`'Layout'`] }],
    },
    {
      title: 'a read of the type of a namespace by a quoted name',
      code: `import * as rows from '@acme/rows';
export type Row = (typeof rows)['Layout'];
`,
      text: `import * as rows from '@acme/rows';
export type Row = (typeof rows)['Frame'];
`,
      renamed: [{ form: 'namespace-read', uses: [`'Layout'`] }],
    },
    {
      title: 'a name destructured from a namespace, whose binding stays',
      code: `import * as rows from '@acme/rows';
const { Layout } = rows;
new Layout();
`,
      text: `import * as rows from '@acme/rows';
const { Frame: Layout } = rows;
new Layout();
`,
      renamed: [{ form: 'namespace-read', uses: ['Layout'] }],
    },
    {
      title: 'a read of the rest of a namespace',
      code: `import * as rows from '@acme/rows';
const { open, ...rest } = rows;
rest.Layout;
`,
      text: `import * as rows from '@acme/rows';
const { open, ...rest } = rows;
rest.Frame;
`,
      renamed: [{ form: 'namespace-read', uses: ['Layout'] }],
    },
    {
      title: 'a name destructured from a namespace under another one',
      code: `import * as rows from '@acme/rows';
const { Layout: Rows } = rows;
`,
      text: `import * as rows from '@acme/rows';
const { Frame: Rows } = rows;
`,
      renamed: [{ form: 'namespace-read', uses: ['Layout'] }],
    },
    {
      title: 'a name assigned from a namespace',
      code: `import * as rows from '@acme/rows';
let Layout;
({ Layout } = rows);
({ Layout: Layout } = rows);
`,
      text: `import * as rows from '@acme/rows';
let Layout;
({ Frame: Layout } = rows);
({ Frame: Layout } = rows);
`,
      renamed: [{ form: 'namespace-read', uses: ['Layout', 'Layout'] }],
    },
    {
      title: 'a member of the export through a namespace, as a type',
      code: `import * as rows from '@acme/rows';
export type Size = rows.Layout.Size;
`,
      text: `import * as rows from '@acme/rows';
export type Size = rows.Frame.Size;
`,
      renamed: [{ form: 'namespace-read', uses: ['Layout'] }],
    },
    {
      title: 'a read through import x = require()',
      path: 'store.cts',
      code: `import rows = require('@acme/rows');
new rows.Layout();
`,
      text: `import rows = require('@acme/rows');
new rows.Frame();
`,
      renamed: [{ form: 'namespace-read', uses: ['Layout'] }],
    },
    {
      title: 'a read of a require() in a JavaScript file',
      path: 'store.cjs',
      code: `const { Layout } = require('@acme/rows');
const rows = require('@acme/rows');
module.exports = { Layout, rows: new rows.Layout() };
`,
      text: `const { Frame: Layout } = require('@acme/rows');
const rows = require('@acme/rows');
module.exports = { Layout, rows: new rows.Frame() };
`,
      renamed: [{ form: 'namespace-read', uses: ['Layout', 'Layout'] }],
    },
    {
      title: 'a read of a value that has the type of the module',
      code: `let rows: typeof import('@acme/rows');
rows.Layout;
`,
      text: `let rows: typeof import('@acme/rows');
rows.Frame;
`,
      renamed: [{ form: 'namespace-read', uses: ['Layout'] }],
    },
    {
      title: 'a type import(), with a member and as a type argument',
      code: `export type Size = import('@acme/rows').Layout.Size;
export type Row = import('@acme/rows').Layout<import('@acme/rows').Layout>;
`,
      text: `export type Size = import('@acme/rows').Frame.Size;
export type Row = import('@acme/rows').Frame<import('@acme/rows').Frame>;
`,
      renamed: [
        { form: 'namespace-read', uses: ['Layout', 'Layout', 'Layout'] },
      ],
    },
    {
      title: 'a read of an awaited import()',
      code: `const rows = await import('@acme/rows');
new rows.Layout();
new (await import('@acme/rows')).Layout();
`,
      text: `const rows = await import('@acme/rows');
new rows.Frame();
new (await import('@acme/rows')).Frame();
`,
      renamed: [{ form: 'namespace-read', uses: ['Layout', 'Layout'] }],
    },
    {
      title: 'a name destructured from an awaited import()',
      code: `const { Layout } = await import('@acme/rows');
new Layout();
`,
      text: `const { Frame: Layout } = await import('@acme/rows');
new Layout();
`,
      renamed: [{ form: 'namespace-read', uses: ['Layout'] }],
    },
    {
      title: 'a read in the callback of an import()',
      code: `import('@acme/rows').then((rows) => rows.Layout);
import('@acme/rows').then(({ Layout }) => ({ Layout }));
`,
      text: `import('@acme/rows').then((rows) => rows.Frame);
import('@acme/rows').then(({ Frame: Layout }) => ({ Layout }));
`,
      renamed: [{ form: 'namespace-read', uses: ['Layout', 'Layout'] }],
    },
    {
      title: 'an augmentation of the module, beside an import',
      code: `import { Layout } from '@acme/rows';
declare module '@acme/rows' {
  interface Layout {
    next: Layout;
  }
}
export const next = (layout: Layout) => layout.next;
`,
      text: `import { Frame } from '@acme/rows';
declare module '@acme/rows' {
  interface Frame {
    next: Frame;
  }
}
export const next = (layout: Frame) => layout.next;
`,
      renamed: [
        { form: 'import', specifier: 'Layout', uses: ['Layout'] },
        { form: 'augmentation', uses: ['Layout', 'Layout'] },
      ],
    },
    {
      title: 'a name beside a default import',
      code: `import Rows, { Layout } from '@acme/rows';
export const rows = new Rows(Layout);
`,
      text: `import Rows, { Frame } from '@acme/rows';
export const rows = new Rows(Frame);
`,
      renamed: [{ form: 'import', specifier: 'Layout', uses: ['Layout'] }],
    },
    {
      title: 'a re-export as the default',
      code: `export { Layout as default } from '@acme/rows';
`,
      text: `export { Frame as default } from '@acme/rows';
`,
      renamed: [{ form: 're-export', specifier: 'Layout as default' }],
    },
    {
      title: 'a type import and a value import in one file',
      code: `import type { Layout } from '@acme/rows';
import { Layout as Rows } from '@acme/rows';
export const rows: Layout = new Rows();
`,
      text: `import type { Frame } from '@acme/rows';
import { Frame as Rows } from '@acme/rows';
export const rows: Frame = new Rows();
`,
      renamed: [
        { form: 'import', specifier: 'Layout', uses: ['Layout'] },
        { form: 'aliased-import', specifier: 'Layout as Rows' },
      ],
    },
    {
      title: 'a JSX element through a namespace',
      path: 'store.tsx',
      code: `import * as rows from '@acme/rows';
export const first = <rows.Layout />;
export const second = <rows.Layout></rows.Layout>;
`,
      text: `import * as rows from '@acme/rows';
export const first = <rows.Frame />;
export const second = <rows.Frame></rows.Frame>;
`,
      renamed: [
        { form: 'namespace-read', uses: ['Layout', 'Layout', 'Layout'] },
      ],
    },
    {
      title: 'a JSX element of a .jsx file',
      path: 'store.jsx',
      code: `import { Layout } from '@acme/rows';
export const rows = <Layout />;
`,
      text: `import { Frame } from '@acme/rows';
export const rows = <Frame />;
`,
      renamed: [{ form: 'import', specifier: 'Layout', uses: ['Layout'] }],
    },
    {
      title: 'a decorator',
      code: `import { Layout } from '@acme/rows';
@Layout
export class Row {
  @Layout() size = 1;
}
`,
      text: `import { Frame } from '@acme/rows';
@Frame
export class Row {
  @Frame() size = 1;
}
`,
      renamed: [
        { form: 'import', specifier: 'Layout', uses: ['Layout', 'Layout'] },
      ],
    },
    {
      title: 'a use in implements, keyof typeof, satisfies and asserts',
      code: `import { Layout } from '@acme/rows';
export class Row implements Layout {}
export type Key = keyof typeof Layout;
export const row = {} satisfies Layout;
export function check(value: unknown): asserts value is Layout {}
`,
      text: `import { Frame } from '@acme/rows';
export class Row implements Frame {}
export type Key = keyof typeof Frame;
export const row = {} satisfies Frame;
export function check(value: unknown): asserts value is Frame {}
`,
      renamed: [
        {
          form: 'import',
          specifier: 'Layout',
          uses: ['Layout', 'Layout', 'Layout', 'Layout'],
        },
      ],
    },
    {
      title: 'a type in the overloads of a function',
      code: `import type { Layout } from '@acme/rows';
export function open(row: Layout): Layout;
export function open(row: string): string;
export function open(row: unknown): unknown { return row; }
`,
      text: `import type { Frame } from '@acme/rows';
export function open(row: Frame): Frame;
export function open(row: string): string;
export function open(row: unknown): unknown { return row; }
`,
      renamed: [
        { form: 'import', specifier: 'Layout', uses: ['Layout', 'Layout'] },
      ],
    },
    {
      title:
        'a name destructured by a quoted key, and not a key of another value',
      code: `import * as rows from '@acme/rows';
let layout;
const { 'Layout': first, 'open': open } = rows;
({ "Layout": layout } = rows);
({ 'Layout': layout } = other);
`,
      text: `import * as rows from '@acme/rows';
let layout;
const { 'Frame': first, 'open': open } = rows;
({ "Frame": layout } = rows);
({ 'Layout': layout } = other);
`,
      renamed: [{ form: 'namespace-read', uses: [`'Layout'`, '"Layout"'] }],
    },
    {
      title: 'a read of an import() that catches its failure',
      code: `const rows = await import('@acme/rows').catch(() => undefined);
if (rows) new rows.Layout();
rows?.Layout;
`,
      text: `const rows = await import('@acme/rows').catch(() => undefined);
if (rows) new rows.Frame();
rows?.Frame;
`,
      renamed: [{ form: 'namespace-read', uses: ['Layout', 'Layout'] }],
    },
    {
      title: 'a read of an import() with a finally() or a second callback',
      code: `const rows = await import('@acme/rows').finally(() => {});
rows.Layout;
import('@acme/rows').then((rows) => rows.Layout, () => undefined);
`,
      text: `const rows = await import('@acme/rows').finally(() => {});
rows.Frame;
import('@acme/rows').then((rows) => rows.Frame, () => undefined);
`,
      renamed: [{ form: 'namespace-read', uses: ['Layout', 'Layout'] }],
    },
    {
      title: 'a read of a variable that an import() is assigned to',
      code: `let rows;
rows = await import('@acme/rows');
rows.Layout;
let lazy: typeof import('@acme/rows') | undefined;
lazy ??= await import('@acme/rows');
lazy.Layout;
`,
      text: `let rows;
rows = await import('@acme/rows');
rows.Frame;
let lazy: typeof import('@acme/rows') | undefined;
lazy ??= await import('@acme/rows');
lazy.Frame;
`,
      renamed: [{ form: 'namespace-read', uses: ['Layout', 'Layout'] }],
    },
    {
      title: 'an import of a file with a syntax error',
      code: `import { Layout } from '@acme/rows';
export const rows = { first: Layout`,
      text: `import { Frame } from '@acme/rows';
export const rows = { first: Frame`,
      renamed: [{ form: 'import', specifier: 'Layout', uses: ['Layout'] }],
    },
    {
      title: 'an import after a byte order mark, with CRLF line ends',
      code: "\uFEFFimport { Layout } from '@acme/rows';\r\nnew Layout();\r\n",
      text: "\uFEFFimport { Frame } from '@acme/rows';\r\nnew Frame();\r\n",
      renamed: [{ form: 'import', specifier: 'Layout', uses: ['Layout'] }],
    },
    {
      title: 'an import after a shebang',
      code: `#!/usr/bin/env node
import { Layout } from '@acme/rows';
new Layout();
`,
      text: `#!/usr/bin/env node
import { Frame } from '@acme/rows';
new Frame();
`,
      renamed: [{ form: 'import', specifier: 'Layout', uses: ['Layout'] }],
    },
  ],
  ({ title, path, code, text, renamed }) =>
    test(`renames ${title}`, () => {
      const result = renameIn(code, path);

      assert.deepEqual(result, { text, renamed, unfollowed: [] });
      assertSettled(code, result, path);
    }),
);

void test.each(
  [
    {
      title: 'a class',
      code: `import { Layout } from '@acme/rows';
class Frame extends Layout {}
`,
      text: `import { Frame as Layout } from '@acme/rows';
class Frame extends Layout {}
`,
    },
    {
      title: 'a parameter over a use',
      code: `import { Layout } from '@acme/rows';
export const first = (Frame: string) => new Layout(Frame);
`,
      text: `import { Frame as Layout } from '@acme/rows';
export const first = (Frame: string) => new Layout(Frame);
`,
    },
    {
      title: 'an import of the new export',
      code: `import { Frame, Layout } from '@acme/rows';
export const rows = [Frame, Layout];
`,
      text: `import { Frame, Frame as Layout } from '@acme/rows';
export const rows = [Frame, Layout];
`,
    },
    {
      title: 'a local, in a file that exports the import again',
      code: `import { Layout } from '@acme/rows';
const Frame = 1;
export { Layout };
export const rows = { Layout };
`,
      text: `import { Frame as Layout } from '@acme/rows';
const Frame = 1;
export { Layout };
export const rows = { Layout };
`,
    },
    {
      title: 'a type parameter',
      code: `import { Layout } from '@acme/rows';
export const first = <Frame>(row: Frame) => new Layout(row);
`,
      text: `import { Frame as Layout } from '@acme/rows';
export const first = <Frame>(row: Frame) => new Layout(row);
`,
    },
    {
      title: 'a label',
      code: `import { Layout } from '@acme/rows';
Frame: for (;;) { new Layout(); break Frame; }
`,
      text: `import { Frame as Layout } from '@acme/rows';
Frame: for (;;) { new Layout(); break Frame; }
`,
    },
    {
      title: 'an enum member',
      code: `import { Layout } from '@acme/rows';
enum Kind { Frame, Row = new Layout().size }
`,
      text: `import { Frame as Layout } from '@acme/rows';
enum Kind { Frame, Row = new Layout().size }
`,
    },
    {
      title: 'a property',
      code: `import { Layout } from '@acme/rows';
new Layout().Frame;
`,
      text: `import { Frame as Layout } from '@acme/rows';
new Layout().Frame;
`,
    },
  ],
  ({ title, code, text }) =>
    test(`keeps the uses of an import when the new name is the one of ${title}`, () => {
      const result = renameIn(code);

      assert.deepEqual(result, {
        text,
        renamed: [{ form: 'kept-import', specifier: 'Layout' }],
        unfollowed: [],
      });
      assertSettled(code, result);
    }),
);

void test.each(
  [
    {
      title: 'a @jsx comment names it',
      newName: 'Frame',
      code: `/** @jsx Layout */
import { Layout } from '@acme/rows';
export const row = <div />;
`,
      text: `/** @jsx Layout */
import { Frame as Layout } from '@acme/rows';
export const row = <div />;
`,
    },
    {
      title: 'a @jsxFrag comment names a member of it',
      newName: 'Frame',
      code: `/** @jsx h @jsxFrag Layout.Rows */
import { Layout, h } from '@acme/rows';
export const row = <></>;
`,
      text: `/** @jsx h @jsxFrag Layout.Rows */
import { Frame as Layout, h } from '@acme/rows';
export const row = <></>;
`,
    },
    {
      title: 'the new name would make its JSX element an HTML element',
      newName: 'frame',
      code: `import { Layout } from '@acme/rows';
export const row = <Layout></Layout>;
`,
      text: `import { frame as Layout } from '@acme/rows';
export const row = <Layout></Layout>;
`,
    },
  ],
  ({ title, newName, code, text }) =>
    test(`keeps the uses of an import when ${title}`, () => {
      const names: Names = [['Layout', newName]];

      const result = renameIn(code, 'store.tsx', names);

      assert.deepEqual(result, {
        text,
        renamed: [{ form: 'kept-import', specifier: 'Layout' }],
        unfollowed: [],
      });
      assertSettled(code, result, 'store.tsx', names);
    }),
);

void test('renames an import to a name in lower case when its JSX elements are members of it', () => {
  const code = `import { Layout } from '@acme/rows';
export const row = <Layout.Row />;
`;
  const names: Names = [['Layout', 'frame']];

  const result = renameIn(code, 'store.tsx', names);

  assert.deepEqual(result, {
    text: `import { frame } from '@acme/rows';
export const row = <frame.Row />;
`,
    renamed: [{ form: 'import', specifier: 'Layout', uses: ['Layout'] }],
    unfollowed: [],
  });
  assertSettled(code, result, 'store.tsx', names);
});

void test('renames a read through a namespace also when the file has the new name', () => {
  const code = `import * as rows from '@acme/rows';
class Frame extends rows.Layout {}
`;

  const result = renameIn(code);

  assert.deepEqual(result, {
    text: `import * as rows from '@acme/rows';
class Frame extends rows.Frame {}
`,
    renamed: [{ form: 'namespace-read', uses: ['Layout'] }],
    unfollowed: [],
  });
  assertSettled(code, result);
});

void test('leaves the rest of a namespace that has the old name', () => {
  const code = `import * as rows from '@acme/rows';
const { open, ...Layout } = rows;
Layout.open;
`;

  const result = renameIn(code);

  assert.deepEqual(result, { text: code, renamed: [], unfollowed: [] });
});

void test.each(
  [
    {
      title: 'an export *, in a file without the old name',
      code: `export * from '@acme/rows';
export * from '@acme/other';
`,
      unfollowed: [{ kind: 'star-export', at: `export * from '@acme/rows';` }],
    },
    {
      title: 'an export * as, in a file without the old name',
      code: `export * as rows from '@acme/rows';
`,
      unfollowed: [
        { kind: 'star-export', at: `export * as rows from '@acme/rows';` },
      ],
    },
    {
      title: 'a require() in a TypeScript file',
      code: `const { Layout } = require('@acme/rows');
new Layout();
`,
      unfollowed: [{ kind: 'require', at: `require('@acme/rows')` }],
    },
    {
      title: 'a require() that the file exports whole',
      path: 'store.cjs',
      code: `module.exports = { ...require('@acme/rows'), Layout: 1 };
`,
      unfollowed: [{ kind: 'require', at: `require('@acme/rows')` }],
    },
    {
      title: 'a require() that createRequire() makes',
      path: 'store.mjs',
      code: `import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { Layout } = require('@acme/rows');
`,
      unfollowed: [{ kind: 'require', at: `require('@acme/rows')` }],
    },
    {
      title: 'a read through a cast, and not a read of another name',
      code: `import * as rows from '@acme/rows';
(rows as any).Layout;
(rows as unknown as Rows)['Layout'];
(rows as any).open();
`,
      unfollowed: [
        { kind: 'cast', at: '(rows as any).Layout' },
        { kind: 'cast', at: `(rows as unknown as Rows)['Layout']` },
      ],
    },
    {
      title: 'a read through a JSDoc cast',
      path: 'store.js',
      code: `import * as rows from '@acme/rows';
export const layout = /** @type {any} */ (rows).Layout;
`,
      unfollowed: [{ kind: 'cast', at: '(rows).Layout' }],
    },
    {
      title: 'a cast whose value goes elsewhere',
      code: `import * as rows from '@acme/rows';
const all = rows as any;
all.Layout;
`,
      unfollowed: [{ kind: 'cast', at: 'rows as any' }],
    },
    {
      title: 'a read by a computed key',
      code: `import * as rows from '@acme/rows';
const key = 'Layout';
rows[key];
const { [key]: layout } = rows;
type Row = (typeof rows)['Layout' | 'open'];
`,
      unfollowed: [
        { kind: 'computed-read', at: 'rows[key]' },
        { kind: 'computed-read', at: '[key]: layout' },
        { kind: 'computed-read', at: `(typeof rows)['Layout' | 'open']` },
      ],
    },
    {
      title: 'the module as an argument, a type argument and an element',
      code: `import * as rows from '@acme/rows';
spyOn(rows, 'Layout');
type Row = Pick<typeof rows, 'Layout'>;
const [{ Layout }] = await Promise.all([import('@acme/rows')]);
`,
      unfollowed: [
        { kind: 'passed-on', at: 'rows' },
        { kind: 'passed-on', at: 'typeof rows' },
        { kind: 'passed-on', at: `import('@acme/rows')` },
      ],
    },
    {
      title: 'the module as the object of in',
      code: `import * as rows from '@acme/rows';
export const known = 'Layout' in rows;
`,
      unfollowed: [{ kind: 'passed-on', at: 'rows' }],
    },
    {
      title: 'an export of the namespace in a file with the old name',
      code: `import * as rows from '@acme/rows';
export { rows };
export default rows;
export const name = 'Layout';
`,
      unfollowed: [
        { kind: 'passed-on', at: 'rows' },
        { kind: 'passed-on', at: 'rows' },
      ],
    },
    {
      title: 'the name of the module that a mock takes',
      code: `mock.module('@acme/rows', { namedExports: { Layout: class {} } });
`,
      unfollowed: [{ kind: 'module-string', at: `'@acme/rows'` }],
    },
    {
      title: 'an augmentation in a file that has the new name',
      code: `import { Frame } from '@acme/rows';
declare module '@acme/rows' {
  interface Layout { next: Frame }
}
`,
      unfollowed: [
        {
          kind: 'module-declaration',
          at: `declare module '@acme/rows' {
  interface Layout { next: Frame }
}`,
        },
      ],
    },
    {
      title: 'a declaration of the module itself',
      path: 'rows.d.ts',
      code: `declare module '@acme/rows' { export class Layout {} }
`,
      unfollowed: [
        {
          kind: 'module-declaration',
          at: `declare module '@acme/rows' { export class Layout {} }`,
        },
      ],
    },
    {
      title: 'a computed key of an assignment',
      code: `import * as rows from '@acme/rows';
const key = 'Layout';
({ [key]: layout } = rows);
`,
      unfollowed: [{ kind: 'computed-read', at: '[key]: layout' }],
    },
    {
      title: 'the module in a value of type any',
      code: `const rows: any = await import('@acme/rows');
rows.Layout;
`,
      unfollowed: [{ kind: 'passed-on', at: `await import('@acme/rows')` }],
    },
    {
      title: 'the module in a variable without a type that a function reads',
      path: 'store.js',
      code: `let rows;
export const open = async () => {
  rows ??= await import('@acme/rows');
  return rows.Layout;
};
`,
      unfollowed: [{ kind: 'passed-on', at: `await import('@acme/rows')` }],
    },
    {
      title: 'an import() that falls back to another value',
      code: `const rows = await import('@acme/rows').catch(() => ({}));
rows.Layout;
`,
      unfollowed: [{ kind: 'passed-on', at: 'rows' }],
    },
    {
      title: 'an import() whose callback does not have its type',
      code: `import('@acme/rows').then((rows: any) => rows.Layout);
import('@acme/rows').then(open);
`,
      unfollowed: [
        { kind: 'passed-on', at: `import('@acme/rows')` },
        { kind: 'passed-on', at: `import('@acme/rows')` },
      ],
    },
    {
      title:
        'the module in an object, an attribute and the result of a function',
      path: 'store.tsx',
      code: `import * as rows from '@acme/rows';
const all = { rows, other: rows };
const element = <Rows rows={rows} />;
function open() { return rows; }
const load = () => import('@acme/rows'); // Layout
`,
      unfollowed: [
        { kind: 'passed-on', at: 'rows' },
        { kind: 'passed-on', at: 'rows' },
        { kind: 'passed-on', at: 'rows' },
        { kind: 'passed-on', at: 'rows' },
        { kind: 'passed-on', at: `import('@acme/rows')` },
      ],
    },
    {
      title: 'the keys of the type of the module',
      code: `import * as rows from '@acme/rows';
export const name: keyof typeof rows = 'Layout';
`,
      unfollowed: [{ kind: 'passed-on', at: 'typeof rows' }],
    },
    {
      title: 'code in a string, and not code that names a longer name',
      code: `export const code = "import { Layout } from '@acme/rows';";
export const other = "import { LayoutRow } from '@acme/rows';";
`,
      unfollowed: [
        { kind: 'code-text', at: `"import { Layout } from '@acme/rows';"` },
      ],
    },
    {
      title: 'code in the parts of a template',
      code: `export const code = \`import { \${name}, Layout } from '\${base}';
import '@acme/rows';\`;
`,
      unfollowed: [
        {
          kind: 'code-text',
          at: `\`import { \${name}, Layout } from '\${base}';
import '@acme/rows';\``,
        },
      ],
    },
    {
      title: 'a reference to the types of the module',
      code: `/// <reference types="@acme/rows" />
export type Row = Layout;
`,
      unfollowed: [{ kind: 'types-reference', at: '@acme/rows' }],
    },
    {
      title: 'an export * at the end of a file without a semicolon',
      code: `export * from '@acme/rows'`,
      unfollowed: [{ kind: 'star-export', at: `export * from '@acme/rows'` }],
    },
    {
      title: 'an export * before a template that does not end',
      code: `export * from '@acme/rows';
export const name = \`Layout`,
      unfollowed: [{ kind: 'star-export', at: `export * from '@acme/rows';` }],
    },
    {
      title: 'a read through a JSDoc @import * as in a TypeScript file',
      code: `/** @import * as rows from '@acme/rows' */
/** @type {rows.Layout} */
export const row: unknown = undefined;
`,
      unfollowed: [{ kind: 'code-text', at: '/** @type {rows.Layout} */' }],
    },
    {
      title: 'a type import() of a template, which TypeScript does not follow',
      code: `export type Row = import(\`@acme/rows\`).Layout;
`,
      unfollowed: [{ kind: 'module-string', at: '`@acme/rows`' }],
    },
    {
      title: 'code in a JSDoc @example and in a {@link}',
      path: 'store.js',
      code: `/**
 * @example
 * import { Layout } from '@acme/rows';
 */
export const rows = open();
/** See {@link import('@acme/rows').Layout}. */
export const row = open();
`,
      unfollowed: [
        {
          kind: 'code-text',
          at: `/**
 * @example
 * import { Layout } from '@acme/rows';
 */`,
        },
        {
          kind: 'code-text',
          at: `/** See {@link import('@acme/rows').Layout}. */`,
        },
      ],
    },
    {
      title: 'code in a comment, over lines too, and not a longer name',
      code: `open(); // import('@acme/rows').Layout
// import { LayoutRow } from '@acme/rows';

// import { Layout } from '@acme/rows-next';

  // import {
  //   Layout,
  // } from '@acme/rows';
open({ /* new Layout() of '@acme/rows' */ });
`,
      unfollowed: [
        { kind: 'code-text', at: `// import('@acme/rows').Layout` },
        {
          kind: 'code-text',
          at: `// import {
  //   Layout,
  // } from '@acme/rows';`,
        },
        { kind: 'code-text', at: `/* new Layout() of '@acme/rows' */` },
      ],
    },
    {
      title: 'a comment that does not end',
      code: `open(); /* new Layout() of '@acme/rows'`,
      unfollowed: [
        { kind: 'code-text', at: `/* new Layout() of '@acme/rows'` },
      ],
    },
    {
      title: 'an import and a re-export in an augmentation of another module',
      code: `declare module '@acme/app' {
  import { open, type Layout } from '@acme/rows';
  import { Layout as Row } from '@acme/rows';
  import { open as start } from '@acme/rows';
  export { Layout } from '@acme/rows';
  interface App { rows: Layout }
}
export {};
`,
      unfollowed: [
        {
          kind: 'module-declaration',
          at: `import { open, type Layout } from '@acme/rows';`,
        },
        {
          kind: 'module-declaration',
          at: `import { Layout as Row } from '@acme/rows';`,
        },
        {
          kind: 'module-declaration',
          at: `export { Layout } from '@acme/rows';`,
        },
      ],
    },
    {
      title: 'an import = require() in an augmentation of another module',
      path: 'store.cts',
      code: `declare module '@acme/app' {
  import rows = require('@acme/rows');
  interface App { rows: rows.Layout }
}
export {};
`,
      unfollowed: [
        {
          kind: 'module-declaration',
          at: `import rows = require('@acme/rows');`,
        },
      ],
    },
    {
      title: 'an import in a global, a namespace or a function',
      code: `declare global {
  import type { Layout } from '@acme/rows';
}
namespace Rows {
  import { Layout } from '@acme/rows';
}
function open() {
  import { Layout } from '@acme/rows';
}
export {};
`,
      unfollowed: [
        {
          kind: 'module-declaration',
          at: `import type { Layout } from '@acme/rows';`,
        },
        {
          kind: 'module-declaration',
          at: `import { Layout } from '@acme/rows';`,
        },
        {
          kind: 'module-declaration',
          at: `import { Layout } from '@acme/rows';`,
        },
      ],
    },
  ],
  ({ title, path, code, unfollowed }) =>
    test(`leaves ${title}, and names it`, () => {
      const result = renameIn(code, path);

      assert.deepEqual(result, { text: code, renamed: [], unfollowed });
    }),
);

void test.each(
  [
    {
      form: 'export { rows }',
      code: `import * as rows from '@acme/rows';
export { rows };
`,
      unfollowed: [{ kind: 'passed-on', at: 'rows' }],
    },
    {
      form: 'export const all = rows',
      code: `import * as rows from '@acme/rows';
export const all = rows;
`,
      unfollowed: [{ kind: 'passed-on', at: 'rows' }],
    },
    {
      form: 'export default { ...rows }',
      code: `import * as rows from '@acme/rows';
export default { ...rows };
`,
      unfollowed: [{ kind: 'passed-on', at: '{ ...rows }' }],
    },
    {
      form: 'an export of the module under another name',
      code: `import * as rows from '@acme/rows';
const all = rows;
export { all };
`,
      unfollowed: [{ kind: 'passed-on', at: 'all' }],
    },
    {
      form: 'an exported function that gives the module',
      code: `export const load = () => import('@acme/rows');
export async function open() {
  const rows = await import('@acme/rows');
  return rows;
}
`,
      unfollowed: [
        { kind: 'passed-on', at: `import('@acme/rows')` },
        { kind: 'passed-on', at: 'rows' },
      ],
    },
    {
      form: 'export { load } of a function that gives the module',
      code: `const load = () => import('@acme/rows');
export { load };
`,
      unfollowed: [{ kind: 'passed-on', at: `import('@acme/rows')` }],
    },
    {
      form: 'module.exports = require()',
      path: 'store.cjs',
      code: `module.exports = require('@acme/rows');
`,
      unfollowed: [{ kind: 'require', at: `require('@acme/rows')` }],
    },
    {
      form: 'module.exports = rows',
      path: 'store.cjs',
      code: `const rows = require('@acme/rows');
module.exports = rows;
`,
      unfollowed: [{ kind: 'passed-on', at: 'rows' }],
    },
    {
      form: 'exports.rows = require()',
      path: 'store.cjs',
      code: `exports.rows = require('@acme/rows');
`,
      unfollowed: [{ kind: 'require', at: `require('@acme/rows')` }],
    },
    {
      form: 'export import rows = require()',
      path: 'store.cts',
      code: `export import rows = require('@acme/rows');
`,
      unfollowed: [
        {
          kind: 'passed-on',
          at: `export import rows = require('@acme/rows');`,
        },
      ],
    },
    {
      form: 'export = rows',
      path: 'store.cts',
      code: `import rows = require('@acme/rows');
export = rows;
`,
      unfollowed: [{ kind: 'passed-on', at: 'rows' }],
    },
  ].flatMap(({ form, path, code, unfollowed }) => [
    { title: `${form} in a file without the old name`, path, code, unfollowed },
    {
      title: `${form} in a file with the old name`,
      path,
      code: `${code}// Layout\n`,
      unfollowed,
    },
  ]),
  ({ title, path, code, unfollowed }) =>
    test(`names ${title}`, () => {
      const result = renameIn(code, path);

      assert.deepEqual(result, { text: code, renamed: [], unfollowed });
    }),
);

void test.each(
  ['store.ts', 'store.tsx', 'store.mts', 'store.cts', 'store.d.ts'],
  (path) =>
    test(`leaves a JSDoc @import in ${path}, where TypeScript binds none, and names it`, () => {
      const code = `/** @import { Layout } from '@acme/rows' */
/** @type {Layout} */
export declare const rows: unknown;
`;

      const result = renameIn(code, path);

      assert.deepEqual(result, {
        text: code,
        renamed: [],
        unfollowed: [
          {
            kind: 'code-text',
            at: `/** @import { Layout } from '@acme/rows' */`,
          },
        ],
      });
    }),
);

void test('renames an import and what TypeScript binds to it, and names the comment and the augmentation that it does not bind', () => {
  const code = `import { Layout } from '@acme/rows';
/** Opens a {@link Layout} of @acme/rows. */
export const open = () => new Layout();
/** @import { Layout } from '@acme/rows' */
declare module '@acme/app' {
  import { Layout } from '@acme/rows';
}
`;

  const result = renameIn(code);

  assert.deepEqual(result, {
    text: `import { Frame } from '@acme/rows';
/** Opens a {@link Frame} of @acme/rows. */
export const open = () => new Frame();
/** @import { Layout } from '@acme/rows' */
declare module '@acme/app' {
  import { Layout } from '@acme/rows';
}
`,
    renamed: [
      { form: 'import', specifier: 'Layout', uses: ['Layout', 'Layout'] },
    ],
    unfollowed: [
      { kind: 'code-text', at: `/** @import { Layout } from '@acme/rows' */` },
      {
        kind: 'module-declaration',
        at: `import { Layout } from '@acme/rows';`,
      },
    ],
  });
  assertSettled(code, result);
});

void test('keeps the uses of a JSDoc @import in the comment that holds it, and does not name it', () => {
  const code = `/**
 * @import { Layout } from '@acme/rows'
 * @typedef {Layout} Row
 */
class Frame {}
`;

  const result = renameIn(code, 'store.js');

  assert.deepEqual(result, {
    text: `/**
 * @import { Frame as Layout } from '@acme/rows'
 * @typedef {Layout} Row
 */
class Frame {}
`,
    renamed: [{ form: 'kept-import', specifier: 'Layout' }],
    unfollowed: [],
  });
  assertSettled(code, result, 'store.js');
});

void test('gives each place at its line in the file', () => {
  const source = ts.createSourceFile(
    'store.ts',
    `import * as rows from '@acme/rows';
new rows.Layout();

new rows.Layout();
export * from '@acme/rows';
`,
    ts.ScriptTarget.Latest,
  );
  const rename = new ExportRename({
    module: '@acme/rows',
    names: new Map(layoutToFrame),
  });
  const line = ({ start }: Place) =>
    source.getLineAndCharacterOfPosition(start).line + 1;

  const { renamed, unfollowed } = rename.in(source);

  assert.deepEqual(
    renamed.flatMap((fact) =>
      fact.form === 'namespace-read' ? fact.uses.map(line) : [],
    ),
    [2, 4],
  );
  assert.deepEqual(unfollowed.map(line), [5]);
});

void test.each(
  [
    {
      title: 'the same name of another module',
      code: `import { Layout } from '@acme/other';
import { open } from '@acme/rows';
open(new Layout());
`,
    },
    {
      title: 'the same name of a path under the module',
      code: `import { Layout } from '@acme/rows/sub';
new Layout();
`,
    },
    {
      title: 'a file without the module',
      code: `import { Layout } from './layout.ts';
export * from './layout.ts';
new Layout();
`,
    },
    {
      title: 'a file without the old name',
      code: `import * as rows from '@acme/rows';
rows[key];
open(rows);
export const read = (rows) => rows;
export const Page = lazy(() => import('@acme/rows'));
`,
    },
  ],
  ({ title, code }) =>
    test(`does nothing to ${title}`, () => {
      const result = renameIn(code);

      assert.deepEqual(result, { text: code, renamed: [], unfollowed: [] });
    }),
);

void test('renames two names, of which one ends with the other', () => {
  const code = `import { Layout, RowLayout } from '@acme/rows';
export const rows = [Layout, RowLayout];
`;
  const names: Names = [
    ['RowLayout', 'RowFrame'],
    ['Layout', 'Frame'],
  ];

  const result = renameIn(code, 'store.ts', names);

  assert.deepEqual(result, {
    text: `import { Frame, RowFrame } from '@acme/rows';
export const rows = [Frame, RowFrame];
`,
    renamed: [
      { form: 'import', specifier: 'Layout', uses: ['Layout'] },
      { form: 'import', specifier: 'RowLayout', uses: ['RowLayout'] },
    ],
    unfollowed: [],
  });
  assertSettled(code, result, 'store.ts', names);
});

void test('names the old name, the new name and the name that stays of each rename', () => {
  const rename = new ExportRename({
    module: '@acme/rows',
    names: new Map([
      ['Layout', 'Frame'],
      ['Row', 'Line'],
    ]),
  });

  const { renamed } = rename.in(
    ts.createSourceFile(
      'store.ts',
      `import { Layout as Rows, Row } from '@acme/rows';
export { Row as Cell } from '@acme/rows';
`,
      ts.ScriptTarget.Latest,
    ),
  );

  assert.deepEqual(
    renamed.map(({ form, oldName, newName }) => ({ form, oldName, newName })),
    [
      { form: 'aliased-import', oldName: 'Layout', newName: 'Frame' },
      { form: 'import', oldName: 'Row', newName: 'Line' },
      { form: 're-export', oldName: 'Row', newName: 'Line' },
    ],
  );
  assert.deepEqual(
    renamed.flatMap((fact) => {
      if (fact.form === 'aliased-import') return fact.alias;
      return fact.form === 're-export' ? fact.exported : [];
    }),
    ['Rows', 'Cell'],
  );
});

void test('refuses two old names with one new name', () => {
  assert.throws(
    () =>
      new ExportRename({
        module: '@acme/rows',
        names: new Map([
          ['Layout', 'Frame'],
          ['Row', 'Line'],
          ['Grid', 'Frame'],
        ]),
      }),
    /Layout and Grid of '@acme\/rows' cannot both become Frame/,
  );
});

void test('gives each name of a chain its next name, in one pass, since a second pass reads the new names as old ones', () => {
  const result = renameIn(
    `import { Frame, Layout } from '@acme/rows';
export const rows = [Frame, Layout];
`,
    'store.ts',
    [
      ['Layout', 'Frame'],
      ['Frame', 'Grid'],
    ],
  );

  assert.deepEqual(result, {
    text: `import { Grid, Frame as Layout } from '@acme/rows';
export const rows = [Grid, Layout];
`,
    renamed: [
      { form: 'import', specifier: 'Frame', uses: ['Frame'] },
      { form: 'kept-import', specifier: 'Layout' },
    ],
    unfollowed: [],
  });
});

void test('gives an import a new name that is also the old name of another export, in one pass, since a second pass reads the new name as the old one', () => {
  const result = renameIn(
    `// Frame and Layout
import { Layout } from '@acme/rows';
new Layout();
`,
    'store.ts',
    [
      ['Layout', 'Frame'],
      ['Frame', 'Grid'],
    ],
  );

  assert.deepEqual(result, {
    text: `// Frame and Layout
import { Frame } from '@acme/rows';
new Frame();
`,
    renamed: [{ form: 'import', specifier: 'Layout', uses: ['Layout'] }],
    unfollowed: [],
  });
});

void test('swaps two names, in one pass, since a second pass reads the new names as old ones', () => {
  const result = renameIn(
    `import { Frame, Layout } from '@acme/rows';
export const rows = [Frame, Layout];
`,
    'store.ts',
    [
      ['Layout', 'Frame'],
      ['Frame', 'Layout'],
    ],
  );

  assert.deepEqual(result, {
    text: `import { Layout as Frame, Frame as Layout } from '@acme/rows';
export const rows = [Frame, Layout];
`,
    renamed: [
      { form: 'kept-import', specifier: 'Frame' },
      { form: 'kept-import', specifier: 'Layout' },
    ],
    unfollowed: [],
  });
});

void test('gives the changes of its facts as one list', () => {
  const rename = new ExportRename({
    module: '@acme/rows',
    names: new Map(layoutToFrame),
  });

  const result = rename.in(
    ts.createSourceFile(
      'store.ts',
      `import { Layout } from '@acme/rows';
import * as rows from '@acme/rows';
export { Layout } from '@acme/rows';
export const all = [Layout, rows.Layout];
`,
      ts.ScriptTarget.Latest,
    ),
  );

  assert.deepEqual(
    result.renamed.map(({ form }) => form),
    ['import', 're-export', 'namespace-read'],
  );
  assert.deepEqual(
    result.changes(),
    result.renamed.flatMap((fact) => [
      ...('specifier' in fact ? fact.specifier.changes : []),
      ...('uses' in fact ? fact.uses.flatMap(({ changes }) => changes) : []),
    ]),
  );
});

void test('lets a caller take the uses of an import and write the import itself', () => {
  const code = `import { Layout } from '@acme/rows';
export const row: Layout = new Layout();
`;
  const rename = new ExportRename({
    module: '@acme/rows',
    names: new Map(layoutToFrame),
  });

  const { renamed } = rename.in(
    ts.createSourceFile('store.ts', code, ts.ScriptTarget.Latest),
  );
  const uses = renamed.flatMap((fact) =>
    fact.form === 'import' ? fact.uses : [],
  );

  assert.equal(
    applyChangesToString(code, [
      { type: ChangeType.Delete, start: 0, length: code.indexOf('\n') },
      {
        type: ChangeType.Insert,
        index: 0,
        text: `import { Frame } from '@acme/frames';`,
      },
      ...uses.flatMap(({ changes }) => changes),
    ]),
    `import { Frame } from '@acme/frames';
export const row: Frame = new Frame();
`,
  );
});

void test('lets a caller leave a fact out and name each of its places', () => {
  const code = `import { Layout } from '@acme/rows';
import * as rows from '@acme/rows';
export const all = [new Layout(), rows.Layout];
rows.Layout;
`;
  const source = ts.createSourceFile('store.ts', code, ts.ScriptTarget.Latest);
  const rename = new ExportRename({
    module: '@acme/rows',
    names: new Map(layoutToFrame),
  });

  const result = rename.in(source);
  const taken = result.renamed.filter(({ form }) => form !== 'namespace-read');
  const left = result.renamed.flatMap((fact) =>
    fact.form === 'namespace-read' ? fact.uses : [],
  );

  assert.equal(
    applyChangesToString(code, result.changes(taken)),
    `import { Frame } from '@acme/rows';
import * as rows from '@acme/rows';
export const all = [new Frame(), rows.Layout];
rows.Layout;
`,
  );
  assert.deepEqual(
    left.map(
      ({ start }) =>
        `store.ts:${source.getLineAndCharacterOfPosition(start).line + 1}`,
    ),
    ['store.ts:3', 'store.ts:4'],
  );
});

void test.each(
  [
    {
      title: 'an import',
      code: `import { Layout } from '@acme/rows';
export { Layout };
export const rows = { Layout };
`,
    },
    {
      title: 'an import with an alias',
      code: `import { Layout as Rows } from '@acme/rows';
new Rows();
`,
    },
    {
      title: 'an import that keeps its uses',
      code: `import { Layout } from '@acme/rows';
class Frame extends Layout {}
`,
    },
    {
      title: 'a re-export',
      code: `export { Layout } from '@acme/rows';
`,
    },
    {
      title: 'a read through a namespace',
      code: `import * as rows from '@acme/rows';
const { Layout } = rows;
new rows.Layout();
`,
    },
    {
      title: 'an augmentation',
      code: `import '@acme/rows';
declare module '@acme/rows' {
  interface Layout {
    size: number;
  }
}
`,
    },
  ],
  ({ title, code }) =>
    test(`does nothing on a second pass over ${title}`, () => {
      const { text } = renameIn(code);

      const second = renameIn(text);

      assert.notEqual(text, code);
      assert.deepEqual(second, { text, renamed: [], unfollowed: [] });
      assertSettled(code, { text });
    }),
);
