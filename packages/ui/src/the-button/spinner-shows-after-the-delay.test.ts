import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';
import { act, createElement } from 'react';

import { reactDom } from '../testing/react-dom.ts';

test('while loading, the spinner shows only after the delay, and each new load waits for the delay again', async () => {
  // Arrange
  await using dom = await reactDom();
  const { ClockProvider, TheButton } = await import('@zukhruf/ui');
  const clock = createClock();
  await using root = dom.createRoot();
  // Happy DOM runs no CSS, so the opacity class of the wrapper of the
  // spinner tells whether it shows; a spinner not in the document does not.
  const spinnerShows = () =>
    document
      .querySelector('svg.animate-spin')
      ?.parentElement?.classList.contains('opacity-100') === true;
  const render = (loading: boolean) =>
    act(async () => {
      root.render(
        createElement(ClockProvider, {
          clock,
          children: createElement(TheButton, { loading, delay: 1000 }, 'Save'),
        }),
      );
    });

  // Act
  await render(true);
  const atStart = spinnerShows();
  await act(() => clock.tickAsync(999));
  const beforeDelay = spinnerShows();
  await act(() => clock.tickAsync(1));
  const afterDelay = spinnerShows();
  await render(false);
  const afterLoad = spinnerShows();
  await render(true);
  const atNextStart = spinnerShows();
  await render(false);
  // The spinner of the first load slides out for 300 ms; after it no timer is left.
  await act(() => clock.tickAsync(300));

  // Assert
  assert.deepEqual(
    { atStart, beforeDelay, afterDelay, afterLoad, atNextStart },
    {
      atStart: false,
      beforeDelay: false,
      afterDelay: true,
      afterLoad: false,
      atNextStart: false,
    },
  );
  assert.equal(clock.countTimers(), 0);
});
