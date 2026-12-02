import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';
import { act, createElement } from 'react';

import { buttonName, statusNames } from '../testing/dom.ts';
import { reactDom } from '../testing/react-dom.ts';

test('a loading button keeps its label as its name before and after the delay, and exposes no status', async () => {
  // Arrange
  await using dom = await reactDom();
  const { ClockProvider, TheButton } = await import('@zukhruf/ui');
  const clock = createClock();
  await using root = dom.createRoot();
  await act(async () => {
    root.render(
      createElement(ClockProvider, {
        clock,
        children: createElement(TheButton, { loading: true }, 'Save'),
      }),
    );
  });

  // Act
  const beforeDelay = buttonName();
  await act(() => clock.tickAsync(300));
  const afterDelay = buttonName();

  // Assert
  assert.deepEqual(
    { beforeDelay, afterDelay, statuses: statusNames() },
    { beforeDelay: 'Save', afterDelay: 'Save', statuses: [] },
  );
  assert.ok(document.querySelector('button [data-slot="spinner"]'));
});
