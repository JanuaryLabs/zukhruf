import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';
import { act, createElement } from 'react';

import { reactDom } from '../testing/react-dom.ts';

test('the focusableWhenDisabled of the caller wins over the one of loading', async () => {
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
        children: [
          createElement(
            TheButton,
            { key: 'off', loading: true, focusableWhenDisabled: false },
            'Not focusable',
          ),
          createElement(
            TheButton,
            { key: 'on', disabled: true, focusableWhenDisabled: true },
            'Focusable',
          ),
        ],
      }),
    );
  });

  // Assert
  assert.deepEqual(
    [...document.querySelectorAll('button')].map((button) => [
      button.textContent,
      button.hasAttribute('disabled'),
    ]),
    [
      ['Not focusable', true],
      ['Focusable', false],
    ],
  );
});
