import assert from 'node:assert/strict';
import { test } from 'node:test';

import { act, createElement } from 'react';

import { reactDom } from '../testing/react-dom.ts';

test('the root renders no element of its own, so each part is a direct child of the container of the owner', async () => {
  // Arrange
  await using dom = await reactDom();
  const { Editable } = await import('@zukhruf/ui');
  const container = document.body.appendChild(document.createElement('li'));
  await using root = dom.createRoot(container);
  const render = (editing: boolean) =>
    act(async () => {
      root.render(
        createElement(Editable, {
          value: 'Draft',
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
              'aria-label': 'Title',
            }),
          ],
        }),
      );
    });

  // Act
  await render(false);
  const whileNotEditing = [...container.children].map((c) => c.tagName);
  await render(true);
  const whileEditing = [...container.children].map((c) => c.tagName);

  // Assert
  assert.deepEqual(whileNotEditing, ['BUTTON']);
  assert.deepEqual(whileEditing, ['INPUT']);
});
