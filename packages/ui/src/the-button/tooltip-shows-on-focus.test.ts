import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';
import { act, createElement } from 'react';

import { reactDom } from '../testing/react-dom.ts';

test('a button with a tooltip shows the tooltip text on focus, and stays one button', async () => {
  // Arrange
  await using dom = await reactDom();
  const { ClockProvider, TheButton } = await import('@zukhruf/ui');
  const clock = createClock();
  await using root = dom.createRoot();
  await act(async () => {
    root.render(
      createElement(ClockProvider, {
        clock,
        children: createElement(
          TheButton,
          { tooltip: 'Open settings' },
          'Settings',
        ),
      }),
    );
  });
  const openBeforeFocus = document.querySelector(
    '[data-slot="tooltip-content"]',
  );

  // Act
  await act(async () => {
    document.querySelector('button')?.focus();
  });

  // Assert
  assert.equal(openBeforeFocus, null);
  const buttons = document.querySelectorAll('button');
  assert.equal(buttons.length, 1);
  assert.match(buttons[0]?.textContent ?? '', /Settings/);
  assert.equal(
    document.querySelector('[data-slot="tooltip-content"]')?.textContent,
    'Open settings',
  );
});
