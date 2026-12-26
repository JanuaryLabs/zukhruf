import assert from 'node:assert/strict';
import { test } from 'node:test';

import { act, createElement } from 'react';

import { reactDom } from '../testing/react-dom.ts';

test('a part outside a Confirm throws with its own name', async () => {
  // Arrange
  await using dom = await reactDom();
  const { Confirm } = await import('@zukhruf/ui');
  await using root = dom.createRoot();

  // Act and assert
  await assert.rejects(async () => {
    await act(async () => {
      root.render(createElement(Confirm.Cancel, null, 'Cancel'));
    });
  }, /<Confirm\.Cancel> must be rendered inside <Confirm>/);
  await assert.rejects(async () => {
    await act(async () => {
      root.render(createElement(Confirm.Action, null, 'Delete'));
    });
  }, /<Confirm\.Action> must be rendered inside <Confirm>/);
});
