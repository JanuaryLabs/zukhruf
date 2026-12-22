import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';
import { Fragment, act, createElement } from 'react';

import { reactDom } from '../testing/react-dom.ts';

// An infinite CSS animation runs while its element is in the document, also
// when opacity hides it: Chromium (Chrome, Electron) drew the hidden spinner
// of an idle button at about 12% of a CPU core (#9625). So a spinner that does
// not show is not in the document.
test('a text button and an icon-only button hold a spinner only from the end of the delay until its slide-out ends, so an idle button animates nothing', async () => {
  // Arrange
  await using dom = await reactDom();
  const { ClockProvider, TheButton } = await import('@zukhruf/ui');
  const { Save } = await import('lucide-react');
  const clock = createClock();
  await using root = dom.createRoot();
  const spinners = () =>
    document.querySelectorAll('[data-slot="spinner"]').length;
  const render = (loading: boolean) =>
    act(async () => {
      root.render(
        createElement(ClockProvider, {
          clock,
          children: createElement(
            Fragment,
            null,
            createElement(
              TheButton,
              { loading, delay: 1000, icon: Save },
              'Save',
            ),
            createElement(TheButton, {
              loading,
              delay: 1000,
              size: 'icon',
              icon: Save,
            }),
          ),
        }),
      );
    });

  // Act
  await render(false);
  const idle = spinners();
  await render(true);
  const beforeDelay = spinners();
  await act(() => clock.tickAsync(1000));
  const loading = spinners();
  await render(false);
  const slidingOut = spinners();
  await act(() => clock.tickAsync(300));
  const afterSlideOut = spinners();

  // Assert
  assert.deepEqual(
    { idle, beforeDelay, loading, slidingOut, afterSlideOut },
    { idle: 0, beforeDelay: 0, loading: 2, slidingOut: 2, afterSlideOut: 0 },
  );
  assert.equal(clock.countTimers(), 0);
});
