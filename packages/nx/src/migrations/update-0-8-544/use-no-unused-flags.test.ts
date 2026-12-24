import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';

import { type NxJsonConfiguration, readJsonFile, updateJson } from '@nx/devkit';

import {
  type GeneratedTsconfig,
  readTsconfig,
} from '../../testing/generated-json.ts';
import { changes, initializedTree } from '../../testing/generator-tree.ts';
import useNoUnusedFlags from './use-no-unused-flags.ts';

test('a repo that ran init before the flags gets the tsconfig.base.json that init writes now', async () => {
  const today = await initializedTree();
  const tree = await initializedTree();
  updateJson(tree, 'tsconfig.base.json', (tsconfig: GeneratedTsconfig) => {
    delete tsconfig.compilerOptions.noUnusedLocals;
    delete tsconfig.compilerOptions.noUnusedParameters;
    return tsconfig;
  });

  useNoUnusedFlags(tree);

  assert.deepEqual(
    readTsconfig(tree, 'tsconfig.base.json'),
    readTsconfig(today, 'tsconfig.base.json'),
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

test('a false that is there stays and is named in a next step, and the other flag is added', async () => {
  const tree = await initializedTree();
  updateJson(tree, 'tsconfig.base.json', (tsconfig: GeneratedTsconfig) => {
    tsconfig.compilerOptions.noUnusedParameters = false;
    delete tsconfig.compilerOptions.noUnusedLocals;
    return tsconfig;
  });

  const { nextSteps } = useNoUnusedFlags(tree);

  const { compilerOptions } = readTsconfig(tree, 'tsconfig.base.json');
  assert.equal(compilerOptions.noUnusedParameters, false);
  assert.equal(compilerOptions.noUnusedLocals, true);
  assert.equal(nextSteps.length, 1);
  assert.match(
    nextSteps[0] ?? '',
    /tsconfig\.base\.json sets "noUnusedParameters": false/,
  );
});

test('a repo whose nx.json init did not write gets no change', async () => {
  const tree = await initializedTree();
  updateJson(tree, 'tsconfig.base.json', (tsconfig: GeneratedTsconfig) => {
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

test('a repo that ran init and has no tsconfig.base.json gets none, and there is no next step', async () => {
  const tree = await initializedTree();
  tree.delete('tsconfig.base.json');

  const { nextSteps } = useNoUnusedFlags(tree);

  assert.equal(tree.exists('tsconfig.base.json'), false);
  assert.deepEqual(nextSteps, []);
});

test('a tsconfig.base.json that Nx cannot parse is left as it is and named in a next step, and the migration does not throw', async () => {
  const tree = await initializedTree();
  const broken = '{ "compilerOptions": { "strict": true \n';
  tree.write('tsconfig.base.json', broken);

  const { nextSteps } = useNoUnusedFlags(tree);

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
    generators['use-no-unused-flags']?.implementation,
    './dist/migrations/update-0-8-544/use-no-unused-flags.js',
  );
});
