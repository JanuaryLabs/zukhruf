import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  constantUiMountCode,
  uiMountCode,
} from '../../generators/pair/files.ts';
import pairGenerator from '../../generators/pair/generator.ts';
import reactAppGenerator from '../../generators/react-app/generator.ts';
import { type Stack, freshBackend } from '../../testing/backend-today.ts';
import { generatedFile } from '../../testing/generator-tree.ts';
import { replaceIn } from '../../testing/replace-in.ts';
import inlineUiRoot from './inline-ui-root.ts';

const appPath = 'apps/backend/src/app.ts';
const step = `inline-ui-root: ${appPath} keeps a constant for UI_ROOT, because pair did not write it or another line reads it too. By hand: read process.env.UI_ROOT in its place, in the check and in the call, and remove the constant`;

const paired: Stack = async (tree) => {
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });
};

test('an app.ts that reads the constant in another line too stays, with a next step', async () => {
  const tree = await freshBackend(paired);
  replaceIn(tree, 'src/app.ts', [
    [uiMountCode, `${constantUiMountCode}\nconsole.log(uiRoot);`],
  ]);
  const before = generatedFile(tree, appPath);

  const { nextSteps } = await inlineUiRoot(tree);

  assert.equal(generatedFile(tree, appPath), before);
  assert.deepEqual(nextSteps, [step]);
});
