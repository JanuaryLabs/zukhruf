import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  type NxJsonConfiguration,
  readJson,
  readJsonFile,
  updateJson,
} from '@nx/devkit';

import {
  type GeneratedTsconfig,
  readTsconfig,
} from '../../testing/generated-json.ts';
import { changes, initializedTree } from '../../testing/generator-tree.ts';
import useDeadCodeAndSideEffectFlags from './use-dead-code-and-side-effect-flags.ts';

const flags = {
  allowUnreachableCode: false,
  allowUnusedLabels: false,
  noUncheckedSideEffectImports: true,
};

/** A repo that ran init before it wrote the flags. */
async function initializedBefore() {
  const tree = await initializedTree();
  updateJson(tree, 'tsconfig.base.json', (tsconfig: GeneratedTsconfig) => {
    for (const flag of Object.keys(flags)) {
      Reflect.deleteProperty(tsconfig.compilerOptions, flag);
    }
    return tsconfig;
  });
  return tree;
}

test('a repo that ran init before the flags gets the three, as the tsconfig.base.json that init writes now has them', async () => {
  const today = await initializedTree();
  const tree = await initializedBefore();

  const { nextSteps } = useDeadCodeAndSideEffectFlags(tree);

  const { compilerOptions } = readTsconfig(tree, 'tsconfig.base.json');
  assert.partialDeepStrictEqual(compilerOptions, flags);
  assert.deepEqual(
    readTsconfig(tree, 'tsconfig.base.json'),
    readTsconfig(today, 'tsconfig.base.json'),
  );
  assert.deepEqual(nextSteps, []);
});

test('values that are there stay and the file is not rewritten', async () => {
  const tree = await initializedTree();
  const text = `${JSON.stringify({ compilerOptions: flags })}\n`;
  tree.write('tsconfig.base.json', text);

  useDeadCodeAndSideEffectFlags(tree);

  assert.equal(tree.read('tsconfig.base.json', 'utf8'), text);
});

test('a flag with the other value stays and is named in a next step, and the other flags are added', async () => {
  const tree = await initializedBefore();
  updateJson(tree, 'tsconfig.base.json', (tsconfig: GeneratedTsconfig) => ({
    ...tsconfig,
    compilerOptions: {
      ...tsconfig.compilerOptions,
      allowUnreachableCode: true,
      noUncheckedSideEffectImports: false,
    },
  }));

  const { nextSteps } = useDeadCodeAndSideEffectFlags(tree);

  const { compilerOptions } = readTsconfig(tree, 'tsconfig.base.json');
  assert.partialDeepStrictEqual(compilerOptions, {
    allowUnreachableCode: true,
    allowUnusedLabels: false,
    noUncheckedSideEffectImports: false,
  });
  assert.equal(nextSteps.length, 2);
  assert.match(
    nextSteps.join('\n'),
    /sets "allowUnreachableCode": true, so it stays;.*\n.*sets "noUncheckedSideEffectImports": false, so it stays;/,
  );
});

test('a tsconfig.base.json with comments and trailing commas keeps them and gains the flags', async () => {
  const tree = await initializedTree();
  tree.write(
    'tsconfig.base.json',
    [
      '{',
      '  "compilerOptions": {',
      '    /* The checks. */ "strict": true, // and no more',
      '  },',
      '}',
      '',
    ].join('\n'),
  );

  useDeadCodeAndSideEffectFlags(tree);

  assert.equal(
    tree.read('tsconfig.base.json', 'utf8'),
    [
      '{',
      '  "compilerOptions": {',
      '    "allowUnreachableCode": false,',
      '    "allowUnusedLabels": false,',
      '    "noUncheckedSideEffectImports": true,',
      '    /* The checks. */ "strict": true, // and no more',
      '  },',
      '}',
      '',
    ].join('\n'),
  );
});

test('a repo whose nx.json init did not write gets no change', async () => {
  const tree = await initializedBefore();
  tree.write(
    'nx.json',
    JSON.stringify({
      ...readJson<NxJsonConfiguration>(tree, 'nx.json'),
      plugins: ['@zukhruf/nx/lint'],
    }),
  );
  const before = changes(tree);

  useDeadCodeAndSideEffectFlags(tree);

  assert.deepEqual(changes(tree), before);
});

test('a tsconfig.base.json that Nx cannot parse is left as it is, and a next step names the flags to add', async () => {
  const tree = await initializedTree();
  const broken = '{ "compilerOptions": { "strict": true \n';
  tree.write('tsconfig.base.json', broken);

  const { nextSteps } = useDeadCodeAndSideEffectFlags(tree);

  assert.equal(tree.read('tsconfig.base.json', 'utf8'), broken);
  assert.equal(nextSteps.length, 1);
  assert.match(
    nextSteps[0] ?? '',
    /is not JSON that Nx reads.*add "allowUnreachableCode": false, "allowUnusedLabels": false, and "noUncheckedSideEffectImports": true to its compilerOptions by hand/,
  );
});

test('migrations.json names the module of the migration, so nx migrate runs it', () => {
  const { generators } = readJsonFile<{
    generators: Record<string, { implementation: string }>;
  }>(join(import.meta.dirname, '../../../migrations.json'));

  assert.equal(
    generators['use-dead-code-and-side-effect-flags']?.implementation,
    './dist/migrations/update-0-8-745/use-dead-code-and-side-effect-flags.js',
  );
});
