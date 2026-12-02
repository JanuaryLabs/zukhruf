import assert from 'node:assert/strict';
import { test } from 'node:test';

import { act, createElement } from 'react';

import { reactDom } from '../testing/react-dom.ts';

test('a part outside an Editable throws with its own name', async () => {
  // Arrange
  await using dom = await reactDom();
  const { Editable } = await import('@zukhruf/ui');
  await using root = dom.createRoot();

  // Act and assert
  await assert.rejects(async () => {
    await act(async () => {
      root.render(createElement(Editable.Input, { 'aria-label': 'Title' }));
    });
  }, /<Editable\.Input> must be rendered inside <Editable>/);
  await assert.rejects(async () => {
    await act(async () => {
      root.render(createElement(Editable.Preview, { 'aria-label': 'Rename' }));
    });
  }, /<Editable\.Preview> must be rendered inside <Editable>/);
});
