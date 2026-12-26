import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';
import { act, createElement } from 'react';

import { reactDom } from '../testing/react-dom.ts';

test('a focused button keeps the focus when loading turns on and off', async () => {
  // Arrange
  await using dom = await reactDom();
  const { ClockProvider, TheButton } = await import('@zukhruf/ui');
  const clock = createClock();
  await using root = dom.createRoot();
  const render = (loading: boolean) =>
    act(async () => {
      root.render(
        createElement(ClockProvider, {
          clock,
          children: createElement(TheButton, { loading }, 'Save'),
        }),
      );
    });
  await render(false);
  const button = document.querySelector('button');
  assert.ok(button);
  await act(async () => button.focus());
  // Happy DOM leaves the focus on an element that becomes disabled, and a
  // browser moves it to the body. So the state also says whether the focused
  // element can hold the focus in a browser.
  const focus = () => ({
    onButton: document.activeElement === button,
    canHoldFocus: !button.matches(':disabled'),
  });

  // Act
  await render(true);
  const whileLoading = focus();
  await render(false);
  const afterLoading = focus();

  // Assert
  assert.deepEqual(whileLoading, { onButton: true, canHoldFocus: true });
  assert.deepEqual(afterLoading, { onButton: true, canHoldFocus: true });
});
