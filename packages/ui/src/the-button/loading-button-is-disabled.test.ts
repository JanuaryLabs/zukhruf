import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';
import { act, createElement } from 'react';

import { reactDom } from '../testing/react-dom.ts';

test('a loading button is disabled, and the same button is enabled when it stops loading', async () => {
  // Arrange
  await using dom = await reactDom();
  const { ClockProvider, TheButton } = await import('@zukhruf/ui');
  const clock = createClock();
  await using root = dom.createRoot();

  // Act
  await act(async () => {
    root.render(
      createElement(ClockProvider, {
        clock,
        children: createElement(TheButton, { loading: true }, 'Save'),
      }),
    );
  });
  const disabledWhileLoading = document.querySelector('button')?.disabled;
  await act(async () => {
    root.render(
      createElement(ClockProvider, {
        clock,
        children: createElement(TheButton, { loading: false }, 'Save'),
      }),
    );
  });

  // Assert
  assert.equal(disabledWhileLoading, true);
  assert.equal(document.querySelector('button')?.disabled, false);
});
