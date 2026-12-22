import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';
import { act, createElement } from 'react';

import { reactDom } from '../testing/react-dom.ts';

// An infinite CSS animation runs while its element is in the document, also
// when opacity hides it: Chromium (Chrome, Electron) drew the hidden spinner
// of an idle button at about 12% of a CPU core (#9625). So a spinner that does
// not show is not in the document.
test(`an icon-only button holds a spinner only from the end of the delay until its slide-out ends, so an idle button animates nothing`, async () => {
  // Arrange
  await using dom = await reactDom();
  const { ClockProvider, TheButton } = await import('@zukhruf/ui');
  const { Save } = await import('lucide-react');
  const clock = createClock();
  await using root = dom.createRoot();
  const holdsSpinner = () =>
    document.querySelector('[data-slot="spinner"]') !== null;
  const render = (loading: boolean) =>
    act(async () => {
      root.render(
        createElement(ClockProvider, {
          clock,
          children: createElement(TheButton, {
            loading,
            delay: 1000,
            size: 'icon',
            icon: Save,
          }),
        }),
      );
    });

  // Act
  await render(false);
  const idle = holdsSpinner();
  await render(true);
  const beforeDelay = holdsSpinner();
  await act(() => clock.tickAsync(1000));
  const loading = holdsSpinner();
  await render(false);
  const slidingOut = holdsSpinner();
  await act(() => clock.tickAsync(300));
  const afterSlideOut = holdsSpinner();

  // Assert
  assert.deepEqual(
    { idle, beforeDelay, loading, slidingOut, afterSlideOut },
    {
      idle: false,
      beforeDelay: false,
      loading: true,
      slidingOut: true,
      afterSlideOut: false,
    },
  );
  assert.equal(clock.countTimers(), 0);
});
