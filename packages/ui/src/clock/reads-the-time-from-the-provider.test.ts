import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';
import { act, createElement } from 'react';

import { reactDom } from '../testing/react-dom.ts';

test('a component below a ClockProvider reads the time from the clock of the provider', async () => {
  // Arrange
  await using dom = await reactDom();
  const { ClockProvider, useClock } = await import('@zukhruf/ui');
  const clock = createClock(1234);
  const Now = () => String(useClock().Date.now());
  const container = document.body.appendChild(document.createElement('div'));
  await using root = dom.createRoot(container);

  // Act
  await act(async () => {
    root.render(
      createElement(ClockProvider, {
        clock,
        children: createElement(Now),
      }),
    );
  });

  // Assert
  assert.equal(container.textContent, '1234');
});
