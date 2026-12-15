import '../../testing/temporary-workspace-root.ts';

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  type NxJsonConfiguration,
  logger,
  readJson,
  readJsonFile,
  updateJson,
} from '@nx/devkit';

import { changes, initializedTree } from '../../testing/generator-tree.ts';
import useNoUnusedFlags from './use-no-unused-flags.ts';

test('a repo that ran init before the flags gets the tsconfig.base.json that init writes now', async () => {
  const today = await initializedTree();
  const tree = await initializedTree();
  updateJson(tree, 'tsconfig.base.json', (tsconfig) => {
    delete tsconfig.compilerOptions.noUnusedLocals;
    delete tsconfig.compilerOptions.noUnusedParameters;
    return tsconfig;
  });

  useNoUnusedFlags(tree);

  assert.deepEqual(
    readJson(tree, 'tsconfig.base.json'),
    readJson(today, 'tsconfig.base.json'),
  );
});

test('values that are there stay and the file is not rewritten', async () => {
  const tree = await initializedTree();
  const text =
    '{ "compilerOptions": { "noUnusedLocals": true, "noUnusedParameters": true } }\n';
  tree.write('tsconfig.base.json', text);

  useNoUnusedFlags(tree);

  assert.equal(tree.read('tsconfig.base.json', 'utf8'), text);
});

test('a tsconfig.base.json with comments and trailing commas keeps them and gains the flags', async () => {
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

  useNoUnusedFlags(tree);

  assert.equal(
    tree.read('tsconfig.base.json', 'utf8'),
    [
      '{',
      '  // The options of every project.',
      '  "compilerOptions": {',
      '    "noUnusedLocals": true,',
      '    "noUnusedParameters": true,',
      '    /* The checks. */ "strict": true, // and no more',
      '  },',
      '}',
      '',
    ].join('\n'),
  );
});

test('a false that is there stays and is logged, and the other flag is added', async (t) => {
  const tree = await initializedTree();
  updateJson(tree, 'tsconfig.base.json', (tsconfig) => {
    tsconfig.compilerOptions.noUnusedParameters = false;
    delete tsconfig.compilerOptions.noUnusedLocals;
    return tsconfig;
  });
  // The tests of this file run at once and share logger: the mock starts
  // after the last await of the arrange step, and the migration does not
  // await.
  const warn = t.mock.method(logger, 'warn', () => {});

  useNoUnusedFlags(tree);

  const { compilerOptions } = readJson(tree, 'tsconfig.base.json');
  assert.equal(compilerOptions.noUnusedParameters, false);
  assert.equal(compilerOptions.noUnusedLocals, true);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(
    String(warn.mock.calls[0]?.arguments[0]),
    /tsconfig\.base\.json sets "noUnusedParameters": false/,
  );
});

test('a repo whose nx.json init did not write gets no change', async () => {
  const tree = await initializedTree();
  updateJson(tree, 'tsconfig.base.json', (tsconfig) => {
    delete tsconfig.compilerOptions.noUnusedLocals;
    delete tsconfig.compilerOptions.noUnusedParameters;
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

  useNoUnusedFlags(tree);

  assert.deepEqual(changes(tree), before);
});

test('a repo that ran init and has no tsconfig.base.json gets none, and nothing is logged', async (t) => {
  const tree = await initializedTree();
  tree.delete('tsconfig.base.json');
  const warn = t.mock.method(logger, 'warn', () => {});

  useNoUnusedFlags(tree);

  assert.equal(tree.exists('tsconfig.base.json'), false);
  assert.equal(warn.mock.callCount(), 0);
});

test('a tsconfig.base.json that Nx cannot parse is left as it is and logged, and the migration does not throw', async (t) => {
  const tree = await initializedTree();
  const broken = '{ "compilerOptions": { "strict": true \n';
  tree.write('tsconfig.base.json', broken);
  const warn = t.mock.method(logger, 'warn', () => {});

  useNoUnusedFlags(tree);

  assert.equal(tree.read('tsconfig.base.json', 'utf8'), broken);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(
    String(warn.mock.calls[0]?.arguments[0]),
    /tsconfig\.base\.json is not JSON that Nx reads/,
  );
});

test('migrations.json names the module of the migration, so nx migrate runs it', () => {
  const { generators } = readJsonFile<{
    generators: Record<string, { implementation: string }>;
  }>(join(import.meta.dirname, '../../../migrations.json'));

  assert.equal(
    generators['use-no-unused-flags']?.implementation,
    './dist/migrations/update-0-8-544/use-no-unused-flags.js',
  );
});
