import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';

import { type NxJsonConfiguration, readJsonFile, updateJson } from '@nx/devkit';

import {
  type GeneratedTsconfig,
  readTsconfig,
} from '../../testing/generated-json.ts';
import { changes, initializedTree } from '../../testing/generator-tree.ts';
import useErasableSyntaxOnly from './use-erasable-syntax-only.ts';

test('a repo that ran init before the option gets the tsconfig.base.json that init writes now', async () => {
  const today = await initializedTree();
  const tree = await initializedTree();
  updateJson(tree, 'tsconfig.base.json', (tsconfig: GeneratedTsconfig) => {
    delete tsconfig.compilerOptions.erasableSyntaxOnly;
    return tsconfig;
  });

  useErasableSyntaxOnly(tree);

  assert.deepEqual(
    readTsconfig(tree, 'tsconfig.base.json'),
    readTsconfig(today, 'tsconfig.base.json'),
  );
});

test('a true that is there stays and the file is not rewritten', async () => {
  const tree = await initializedTree();
  const text = '{ "compilerOptions": { "erasableSyntaxOnly": true } }\n';
  tree.write('tsconfig.base.json', text);

  useErasableSyntaxOnly(tree);

  assert.equal(tree.read('tsconfig.base.json', 'utf8'), text);
});

test('a tsconfig.base.json with comments and trailing commas keeps them and gains the flag', async () => {
  const tree = await initializedTree();
  tree.write(
    'tsconfig.base.json',
    [
      '{',
      '  // The options of every project.',
      '  "compilerOptions": {',
      '    /* The checks. */ "strict": true, // and no more',
      '  },',
      '}',
      '',
    ].join('\n'),
  );

  useErasableSyntaxOnly(tree);

  assert.equal(
    tree.read('tsconfig.base.json', 'utf8'),
    [
      '{',
      '  // The options of every project.',
      '  "compilerOptions": {',
      '    "erasableSyntaxOnly": true,',
      '    /* The checks. */ "strict": true, // and no more',
      '  },',
      '}',
      '',
    ].join('\n'),
  );
});

test('a false that is there stays and is named in a next step', async () => {
  const tree = await initializedTree();
  updateJson(tree, 'tsconfig.base.json', (tsconfig: GeneratedTsconfig) => {
    tsconfig.compilerOptions.erasableSyntaxOnly = false;
    return tsconfig;
  });

  const { nextSteps } = useErasableSyntaxOnly(tree);

  assert.equal(
    readTsconfig(tree, 'tsconfig.base.json').compilerOptions.erasableSyntaxOnly,
    false,
  );
  assert.equal(nextSteps.length, 1);
  assert.match(
    nextSteps[0] ?? '',
    /tsconfig\.base\.json sets "erasableSyntaxOnly": false/,
  );
});

test('a repo whose nx.json init did not write gets no change', async () => {
  const tree = await initializedTree();
  updateJson(tree, 'tsconfig.base.json', (tsconfig: GeneratedTsconfig) => {
    delete tsconfig.compilerOptions.erasableSyntaxOnly;
    return tsconfig;
  });
  updateJson(tree, 'nx.json', (nxJson: NxJsonConfiguration) => {
    assert.ok(nxJson.plugins, 'init writes plugins');
    nxJson.plugins = nxJson.plugins.filter(
      (plugin) =>
        (typeof plugin === 'string' ? plugin : plugin.plugin) !==
        '@zukhruf/nx/test',
    );
    return nxJson;
  });
  const before = changes(tree);

  useErasableSyntaxOnly(tree);

  assert.deepEqual(changes(tree), before);
});

test('a repo that ran init and has no tsconfig.base.json gets none, and there is no next step', async () => {
  const tree = await initializedTree();
  tree.delete('tsconfig.base.json');

  const { nextSteps } = useErasableSyntaxOnly(tree);

  assert.equal(tree.exists('tsconfig.base.json'), false);
  assert.deepEqual(nextSteps, []);
});

test('a tsconfig.base.json that Nx cannot parse is left as it is and named in a next step, and the migration does not throw', async () => {
  const tree = await initializedTree();
  const broken = '{ "compilerOptions": { "strict": true \n';
  tree.write('tsconfig.base.json', broken);

  const { nextSteps } = useErasableSyntaxOnly(tree);

  assert.equal(tree.read('tsconfig.base.json', 'utf8'), broken);
  assert.equal(nextSteps.length, 1);
  assert.match(
    nextSteps[0] ?? '',
    /tsconfig\.base\.json is not JSON that Nx reads/,
  );
});

test('migrations.json names the module of the migration, so nx migrate runs it', () => {
  const { generators } = readJsonFile<{
    generators: Record<string, { implementation: string }>;
  }>(join(import.meta.dirname, '../../../migrations.json'));

  assert.equal(
    generators['use-erasable-syntax-only']?.implementation,
    './dist/migrations/update-0-8-382/use-erasable-syntax-only.js',
  );
});
