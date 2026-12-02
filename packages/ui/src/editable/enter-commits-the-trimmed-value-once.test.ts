import assert from 'node:assert/strict';
import { test } from 'node:test';

import { act, createElement } from 'react';

import { input, press, typeInto } from '../testing/dom.ts';
import { reactDom } from '../testing/react-dom.ts';

test('Enter commits the trimmed value once, and a blank or unchanged value ends the edit with no commit', async () => {
  // Arrange
  await using dom = await reactDom();
  const { Editable } = await import('@zukhruf/ui');
  const commits: string[] = [];
  const editAndPressEnter = async (text: string) => {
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
    await act(async () => typeInto(input(), text));
    await act(async () => press(input(), 'Enter'));
    return document.querySelector('input') !== null;
  };

  // Act
  const afterChanged = await editAndPressEnter('  Final  ');
  const afterBlank = await editAndPressEnter('   ');
  const afterUnchanged = await editAndPressEnter(' Draft ');

  // Assert
  assert.deepEqual(commits, ['Final']);
  assert.deepEqual(
    { afterChanged, afterBlank, afterUnchanged },
    { afterChanged: false, afterBlank: false, afterUnchanged: false },
  );
});
