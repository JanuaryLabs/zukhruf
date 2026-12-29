import assert from 'node:assert/strict';
import { test } from 'node:test';

import { updateJson } from '@nx/devkit';

import {
  type GeneratedTsconfig,
  readTsconfig,
} from '../../testing/generated-json.ts';
import { initializedTree } from '../../testing/generator-tree.ts';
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
