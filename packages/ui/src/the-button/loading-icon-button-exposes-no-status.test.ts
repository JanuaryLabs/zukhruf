import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';
import { act, createElement } from 'react';

import { statusNames } from '../testing/dom.ts';
import { reactDom } from '../testing/react-dom.ts';

test('a loading icon button exposes no status, before or after the delay', async () => {
  // Arrange
  await using dom = await reactDom();
  const { Settings } = await import('lucide-react');
  const { ClockProvider, TheButton } = await import('@zukhruf/ui');
  const clock = createClock();
  await using root = dom.createRoot();
  await act(async () => {
    root.render(
      createElement(ClockProvider, {
        clock,
        children: createElement(TheButton, {
          loading: true,
          size: 'icon',
          icon: Settings,
          tooltip: 'Open settings',
        }),
      }),
    );
  });

  // Act
  await act(() => clock.tickAsync(299));
  const beforeDelay = statusNames();
  await act(() => clock.tickAsync(1));
  const afterDelay = statusNames();

  // Assert
  assert.deepEqual(
    { beforeDelay, afterDelay },
    { beforeDelay: [], afterDelay: [] },
  );
  assert.ok(document.querySelector('button [data-slot="spinner"]'));
});
