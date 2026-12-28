import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import {
  constantUiMountCode,
  uiMountCode,
} from '../../generators/pair/files.ts';
import pairGenerator from '../../generators/pair/generator.ts';
import reactAppGenerator from '../../generators/react-app/generator.ts';
import { type Stack, freshBackend } from '../../testing/backend-today.ts';
import { fileContents, generatedFile } from '../../testing/generator-tree.ts';
import { replaceIn } from '../../testing/replace-in.ts';
import inlineUiRoot from './inline-ui-root.ts';

const appPath = 'apps/backend/src/app.ts';
const step = `inline-ui-root: ${appPath} keeps a constant for UI_ROOT, because pair did not write it or another line reads it too. By hand: read process.env.UI_ROOT in its place, in the check and in the call, and remove the constant`;

const paired: Stack = async (tree) => {
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });
};

test('a paired backend ends as a fresh one, and a second run changes nothing', async () => {
  const tree = await freshBackend(paired);
  const expected = fileContents(tree);
  replaceIn(tree, 'src/app.ts', [[uiMountCode, constantUiMountCode]]);
  const old = fileContents(tree);

  const first = await inlineUiRoot(tree);
  const migrated = fileContents(tree);
  const second = await inlineUiRoot(tree);

  assert.notDeepEqual(old, expected);
  assert.deepEqual(migrated, expected);
  assert.deepEqual(first, { nextSteps: [] });
  assert.deepEqual(fileContents(tree), migrated);
  assert.deepEqual(second, { nextSteps: [] });
});

test('a backend with no web app stays, with no next step', async () => {
  const tree = await freshBackend();
  const before = fileContents(tree);

  const result = await inlineUiRoot(tree);

  assert.deepEqual(fileContents(tree), before);
  assert.deepEqual(result, { nextSteps: [] });
});

void test.each(
  [
    {
      what: 'has the constant under another name',
      code: constantUiMountCode.replaceAll('uiRoot', 'webRoot'),
    },
    {
      what: 'reads the constant in another line too',
      code: `${constantUiMountCode}\nconsole.log(uiRoot);`,
    },
  ],
  ({ what, code }) =>
    test(`an app.ts that ${what} stays, with a next step`, async () => {
      const tree = await freshBackend(paired);
      replaceIn(tree, 'src/app.ts', [[uiMountCode, code]]);
      const before = generatedFile(tree, appPath);

      const { nextSteps } = await inlineUiRoot(tree);

      assert.equal(generatedFile(tree, appPath), before);
      assert.deepEqual(nextSteps, [step]);
    }),
);
