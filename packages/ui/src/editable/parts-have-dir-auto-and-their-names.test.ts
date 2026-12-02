import assert from 'node:assert/strict';
import { test } from 'node:test';

import { act, createElement } from 'react';

import { input } from '../testing/dom.ts';
import { reactDom } from '../testing/react-dom.ts';

test('the Input and the Preview have dir="auto" and the accessible names they are given', async () => {
  // Arrange
  await using dom = await reactDom();
  const { Editable } = await import('@zukhruf/ui');
  await using root = dom.createRoot();
  const render = (editing: boolean) =>
    act(async () => {
      root.render(
        createElement(Editable, {
          value: 'عنوان',
          editing,
          onEditingChange: () => undefined,
          onValueCommit: async () => undefined,
          children: [
            createElement(Editable.Preview, {
              key: 'preview',
              'aria-label': 'Rename',
            }),
            createElement(Editable.Input, {
              key: 'input',
              'aria-labelledby': 'title-label',
            }),
          ],
        }),
      );
    });

  // Act
  await render(false);
  const preview = document.querySelector('button');
  const previewAttributes = {
    dir: preview?.getAttribute('dir'),
    label: preview?.getAttribute('aria-label'),
  };
  await render(true);
  const field = input();

  // Assert
  assert.deepEqual(previewAttributes, { dir: 'auto', label: 'Rename' });
  assert.deepEqual(
    {
      dir: field.getAttribute('dir'),
      labelledBy: field.getAttribute('aria-labelledby'),
    },
    { dir: 'auto', labelledBy: 'title-label' },
  );
});
