import assert from 'node:assert/strict';
import { test } from 'node:test';

import { act, createElement } from 'react';

import { input, nextFrame } from '../testing/dom.ts';
import { reactDom } from '../testing/react-dom.ts';

test('opening the edit focuses the input with its whole text selected', async () => {
  // Arrange
  await using dom = await reactDom();
  const { Editable } = await import('@zukhruf/ui');
  await using root = dom.createRoot();
  await act(async () => {
    root.render(
      createElement(Editable, {
        value: 'Quarterly report',
        onValueCommit: async () => undefined,
        children: [
          createElement(Editable.Preview, {
            key: 'preview',
            'aria-label': 'Rename',
          }),
          createElement(Editable.Input, {
            key: 'input',
            'aria-label': 'Title',
          }),
        ],
      }),
    );
  });

  // Act
  await act(async () => {
    document.querySelector('button')?.click();
  });
  await act(nextFrame);

  // Assert
  const field = input();
  assert.equal(document.activeElement, field);
  assert.deepEqual(
    { start: field.selectionStart, end: field.selectionEnd },
    { start: 0, end: 'Quarterly report'.length },
  );
});
