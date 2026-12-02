import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';
import { act, createElement } from 'react';

import { reactDom } from '../testing/react-dom.ts';

test('a Lucide icon component given as the icon draws its svg', async () => {
  // Arrange
  await using dom = await reactDom();
  const { Trash } = await import('lucide-react');
  const { ClockProvider, TheButton } = await import('@zukhruf/ui');
  const clock = createClock();
  await using root = dom.createRoot();

  // Act
  await act(async () => {
    root.render(
      createElement(ClockProvider, {
        clock,
        children: createElement(TheButton, { icon: Trash }, 'Delete'),
      }),
    );
  });

  // Assert
  assert.ok(document.querySelector('button svg.lucide-trash'));
});
