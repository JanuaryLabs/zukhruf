import assert from 'node:assert/strict';
import { test } from 'node:test';

import { act, createElement } from 'react';

import { input, press, typeInto } from '../testing/dom.ts';
import { reactDom } from '../testing/react-dom.ts';

test('Enter while an input method is composing does nothing', async () => {
  // Arrange
  await using dom = await reactDom();
  const { Editable } = await import('@zukhruf/ui');
  const commits: string[] = [];
  await using root = dom.createRoot();
  await act(async () => {
    root.render(
      createElement(Editable, {
        value: 'Draft',
        defaultEditing: true,
        onValueCommit: async (next: string) => {
          commits.push(next);
        },
        children: createElement(Editable.Input, { 'aria-label': 'Title' }),
      }),
    );
  });
  await act(async () => typeInto(input(), '漢字'));

  // Act
  await act(async () => press(input(), 'Enter', { isComposing: true }));
  await act(async () => press(input(), 'Escape', { isComposing: true }));

  // Assert
  assert.deepEqual(commits, []);
  assert.equal(input().value, '漢字');
});
