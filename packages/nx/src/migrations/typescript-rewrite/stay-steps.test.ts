import assert from 'node:assert/strict';

import * as ts from 'typescript';

import { test } from '@zukhruf/parameterized-test';

import { ExportRename } from './export-rename.ts';
import { StaySteps } from './stay-steps.ts';

/** What a person reads for each place of `code` that the rename of these names of @acme/rows leaves. */
function readSteps(
  code: string,
  names: ReadonlyMap<string, string> = new Map([['Layout', 'Frame']]),
) {
  const module = '@acme/rows';
  const rename = new ExportRename({ module, names });
  const stays = new StaySteps({ module, names });
  return rename
    .in(ts.createSourceFile('store.ts', code, ts.ScriptTarget.Latest))
    .unfollowed.map((place) => stays.for(place));
}

const inText = {
  what: "has a text or a comment that names '@acme/rows' with Layout",
  step: 'where it means an export of the module, write Frame in place of Layout',
};
const inBlock = {
  what: "has a declare module of '@acme/rows', or an import or a re-export of it inside a block",
  step: 'where an old name is in it, write Frame in place of Layout',
};

void test.each(
  [
    {
      title: 'an export * of the module',
      code: `export * from '@acme/rows';`,
      read: {
        what: "re-exports every name of '@acme/rows', which no longer exports Layout",
        step: 'where a module takes an old name from this file, take Frame in place of Layout',
      },
    },
    {
      title: 'a require() in a TypeScript file',
      code: `const { Layout } = require('@acme/rows');`,
      read: {
        what: "loads '@acme/rows' with a require() that the rename cannot follow",
        step: 'where an old name is read from its value, read Frame in place of Layout',
      },
    },
    {
      title: 'a read through a cast',
      code: `import * as rows from '@acme/rows';
export const layout = (rows as any).Layout;`,
      read: {
        what: "reads '@acme/rows' through a cast, which hides its names from the rename",
        step: 'where an old name is read through it, read Frame in place of Layout',
      },
    },
    {
      title: 'a read by a computed key',
      code: `import * as rows from '@acme/rows';
const key = 'Layout';
export const layout = rows[key];`,
      read: {
        what: "reads '@acme/rows' by a key that is no plain name",
        step: 'where the key is an old name, read Frame in place of Layout',
      },
    },
    {
      title: 'the module as an argument',
      code: `import * as rows from '@acme/rows';
spyOn(rows, 'Layout');`,
      read: {
        what: "exports or passes on the whole of '@acme/rows'",
        step: 'where the code that takes it reads an old name, read Frame in place of Layout',
      },
    },
    {
      title: 'the name of the module that a mock takes',
      code: `mock.module('@acme/rows', () => ({ Layout: class {} }));`,
      read: {
        what: "names '@acme/rows' in a string",
        step: 'where the code around it has an old name, write Frame in place of Layout',
      },
    },
    {
      title: 'code in a string',
      code: `export const code = "import { Layout } from '@acme/rows';";`,
      read: inText,
    },
    {
      title: 'code in a template',
      code: `export const code = \`import { Layout, \${name} } from '@acme/rows';\`;`,
      read: inText,
    },
    {
      title: 'code in a comment',
      code: `// import { Layout } from '@acme/rows';`,
      read: inText,
    },
    {
      title: 'a JSDoc @import in a TypeScript file',
      code: `/** @import { Layout } from '@acme/rows' */`,
      read: inText,
    },
    {
      title: 'a declaration of the module itself',
      code: `declare module '@acme/rows' {
  export class Layout {}
}`,
      read: inBlock,
    },
    {
      title: 'an augmentation in a file that has the new name',
      code: `import type { Frame } from '@acme/rows';
declare module '@acme/rows' {
  interface Layout { next: Frame }
}`,
      read: inBlock,
    },
    {
      title: 'a re-export in an augmentation of another module',
      code: `declare module '@acme/app' {
  export { Layout } from '@acme/rows';
}
export {};`,
      read: inBlock,
    },
    {
      title: 'an import in a function',
      code: `function open() {
  import { Layout } from '@acme/rows';
}
export {};`,
      read: inBlock,
    },
    {
      title: 'a reference directive',
      code: `/// <reference types="@acme/rows" />`,
      read: {
        what: "loads the types of '@acme/rows' with a reference directive",
        step: 'where an old name is read through them, read Frame in place of Layout',
      },
    },
  ],
  ({ title, code, read }) =>
    test(`${title} that stays has a step to take by hand`, () => {
      assert.deepEqual(readSteps(code), [read]);
    }),
);

test('each old name has its new name in the step', () => {
  const read = readSteps(
    `export * from '@acme/rows';
export const code = "import { Layout } from '@acme/rows';";`,
    new Map([
      ['Layout', 'Frame'],
      ['Row', 'Line'],
    ]),
  );

  assert.deepEqual(read, [
    {
      what: "re-exports every name of '@acme/rows', which no longer exports Layout and Row",
      step: 'where a module takes an old name from this file, take Frame in place of Layout and Line in place of Row',
    },
    {
      what: "has a text or a comment that names '@acme/rows' with Layout or Row",
      step: 'where it means an export of the module, write Frame in place of Layout and Line in place of Row',
    },
  ]);
});
