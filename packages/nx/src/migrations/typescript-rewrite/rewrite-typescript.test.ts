import assert from 'node:assert/strict';

import { readJson, writeJson } from '@nx/devkit';
import * as ts from 'typescript';

import { test } from '@zukhruf/parameterized-test';

import { generatorTree } from '../../testing/generator-tree.ts';
import { captureLogs } from '../../testing/logger.ts';
import {
  type TypeScriptRewrite,
  rewriteTypeScript,
} from './rewrite-typescript.ts';

/**
 * A migration from @acme/legacy to @acme/modern: each `Legacy.setup();`
 * goes, and each `new Legacy()` becomes `new Modern()`.
 */
function legacyToModern(
  rangeOf: readonly [string, ...string[]],
): TypeScriptRewrite<'Modern'> {
  return {
    name: 'legacy-to-modern',
    reads: ['@acme/legacy'],
    imports: { Modern: '@acme/modern' },
    removed: new Map([['@acme/legacy', new Set(['Legacy'])]]),
    dependencies: { rangeOf, onto: '@acme/modern', alongside: [] },
    rewrite: (file) => {
      const visit = (node: ts.Node): void => {
        if (
          ts.isExpressionStatement(node) &&
          file.text(node) === 'Legacy.setup();'
        ) {
          if (file.deleteStatement(node))
            file.info(node, 'drops Legacy.setup()');
          else file.byHand(node, 'Legacy.setup() is the body', 'delete it');
          return;
        }
        if (ts.isNewExpression(node) && file.text(node) === 'new Legacy()') {
          file.replace(node, `new ${file.imports.value('Modern')}()`);
          return;
        }
        ts.forEachChild(node, visit);
      };
      visit(file.source);
    },
  };
}

test('a statement in a block goes with its line, and one that is the body of an if stays and is logged', async () => {
  const tree = generatorTree();
  const path = 'libs/a/src/index.ts';
  tree.write(
    path,
    `import { Legacy } from '@acme/legacy';

if (ready) Legacy.setup();
{
  Legacy.setup();
}
`,
  );

  const logs = await captureLogs(() =>
    rewriteTypeScript(tree, legacyToModern(['@acme/legacy'])),
  );

  assert.equal(
    tree.read(path, 'utf8'),
    `import { Legacy } from '@acme/legacy';

if (ready) Legacy.setup();
{
}
`,
  );
  assert.deepEqual(
    logs.info.map(([message]) => message),
    ['legacy-to-modern: libs/a/src/index.ts:5 drops Legacy.setup()'],
  );
  assert.deepEqual(
    logs.warn.map(([message]) => message),
    [
      'legacy-to-modern: libs/a/src/index.ts:3 Legacy.setup() is the body, so it stays; delete it by hand.',
    ],
  );
});

test('a file under a dist folder stays', async () => {
  const tree = generatorTree();
  const text = `import { Legacy } from '@acme/legacy';

export const legacy = new Legacy();
`;
  tree.write('libs/a/dist/index.ts', text);
  tree.write('libs/a/src/index.ts', text);

  await captureLogs(() =>
    rewriteTypeScript(tree, legacyToModern(['@acme/legacy'])),
  );

  assert.equal(tree.read('libs/a/dist/index.ts', 'utf8'), text);
  assert.equal(
    tree.read('libs/a/src/index.ts', 'utf8'),
    `import { Modern } from '@acme/modern';

export const legacy = new Modern();
`,
  );
});

void test.each(
  [
    {
      declared: {
        devDependencies: { '@acme/legacy': '^1.0.0' },
        peerDependencies: { '@acme/other': '^2.0.0' },
      },
      added: {
        devDependencies: {
          '@acme/legacy': '^1.0.0',
          '@acme/modern': '^1.0.0',
        },
        peerDependencies: { '@acme/other': '^2.0.0' },
      },
      log: 'gets @acme/modern ^1.0.0 in devDependencies, the range of its @acme/legacy',
    },
    {
      declared: { peerDependencies: { '@acme/other': '^2.0.0' } },
      added: {
        peerDependencies: {
          '@acme/modern': '^2.0.0',
          '@acme/other': '^2.0.0',
        },
      },
      log: 'gets @acme/modern ^2.0.0 in peerDependencies, the range of its @acme/other',
    },
  ],
  ({ declared, added, log }) =>
    test(`a package.json with ${JSON.stringify(declared)} ${log}`, async () => {
      const tree = generatorTree();
      writeJson(tree, 'libs/a/package.json', { name: '@acme/a', ...declared });
      tree.write(
        'libs/a/src/index.ts',
        `import { Legacy } from '@acme/legacy';

export const legacy = new Legacy();
`,
      );

      const logs = await captureLogs(() =>
        rewriteTypeScript(
          tree,
          legacyToModern(['@acme/legacy', '@acme/other']),
        ),
      );

      assert.deepEqual(readJson(tree, 'libs/a/package.json'), {
        name: '@acme/a',
        ...added,
      });
      assert.deepEqual(
        logs.info.map(([message]) => message),
        [`legacy-to-modern: libs/a/package.json ${log}; run npm install`],
      );
    }),
);

test('a package.json that declares the package the code moves onto is the project of the file, so the one above it stays', async () => {
  const tree = generatorTree();
  const root = { name: '@acme/source', dependencies: { '@acme/legacy': '^1' } };
  const project = { name: '@acme/a', dependencies: { '@acme/modern': '^3' } };
  writeJson(tree, 'package.json', root);
  writeJson(tree, 'libs/a/package.json', project);
  tree.write(
    'libs/a/src/index.ts',
    `import { Legacy } from '@acme/legacy';

export const legacy = new Legacy();
`,
  );

  const logs = await captureLogs(() =>
    rewriteTypeScript(tree, legacyToModern(['@acme/legacy'])),
  );

  assert.deepEqual(readJson(tree, 'package.json'), root);
  assert.deepEqual(readJson(tree, 'libs/a/package.json'), project);
  assert.deepEqual(logs.info, []);
  assert.deepEqual(logs.warn, []);
});
