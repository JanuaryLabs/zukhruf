import assert from 'node:assert/strict';
import { test } from 'node:test';

import { act, createElement } from 'react';

import { input, nextFrame, press } from '../testing/dom.ts';
import { reactDom } from '../testing/react-dom.ts';

test('an uncontrolled Preview click opens the edit and reports it, and after a cancel the Preview has focus', async () => {
  // Arrange
  await using dom = await reactDom();
  const { Editable } = await import('@zukhruf/ui');
  const editingChanges: boolean[] = [];
  await using root = dom.createRoot();
  await act(async () => {
    root.render(
      createElement(Editable, {
        value: 'Draft',
        onEditingChange: (editing: boolean) => {
          editingChanges.push(editing);
        },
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
  await act(async () => document.querySelector('button')?.click());
  const inputShown = document.querySelector('input') !== null;
  await act(nextFrame);
  await act(async () => press(input(), 'Escape'));
  await act(nextFrame);

  // Assert
  assert.equal(inputShown, true);
  assert.deepEqual(editingChanges, [true, false]);
  const preview = document.querySelector('button');
  assert.ok(preview);
  assert.equal(document.activeElement, preview);
  assert.equal(preview.textContent, 'Draft');
});
