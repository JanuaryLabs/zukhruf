import assert from 'node:assert/strict';
import { test } from 'node:test';

import { act, createElement } from 'react';

import { reactDom } from '../testing/react-dom.ts';

test('a button with no ClockProvider above it throws at its first render, also when it never loads', async () => {
  // Arrange
  await using dom = await reactDom();
  const { TheButton } = await import('@zukhruf/ui');
  await using root = dom.createRoot();

  // Act and assert
  await assert.rejects(async () => {
    await act(async () => {
      root.render(createElement(TheButton, {}, 'Save'));
    });
  }, /ClockProvider/);
});
