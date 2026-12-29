import assert from 'node:assert/strict';
import { test } from 'node:test';

import { updateJson } from '@nx/devkit';

import {
  type GeneratedTsconfig,
  readTsconfig,
} from '../../testing/generated-json.ts';
import { initializedTree } from '../../testing/generator-tree.ts';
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
