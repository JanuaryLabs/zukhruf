import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';
import { act, createElement } from 'react';

import { reactDom } from '../testing/react-dom.ts';

test('a click, Enter and Space on a loading submit button call no handler and submit no form', async () => {
  // Arrange
  await using dom = await reactDom();
  const { ClockProvider, TheButton } = await import('@zukhruf/ui');
  const clock = createClock();
  await using root = dom.createRoot();
  const calls: string[] = [];
  const render = (loading: boolean) =>
    act(async () => {
      root.render(
        createElement(ClockProvider, {
          clock,
          children: createElement(
            'form',
            {
              onSubmit: (event: React.SubmitEvent) => {
                event.preventDefault();
                calls.push('submit');
              },
            },
            createElement(
              TheButton,
              {
                loading,
                type: 'submit',
                onClick: () => void calls.push('click'),
              },
              'Save',
            ),
          ),
        }),
      );
    });
  // A browser clicks a button from the keyboard only when the keydown is not
  // prevented. Happy DOM makes no such click, so the test reads the keydown.
  const activate = () =>
    act(async () => {
      const button = document.querySelector('button');
      assert.ok(button);
      for (const key of ['Enter', ' ']) {
        const keydown = new KeyboardEvent('keydown', {
          key,
          bubbles: true,
          cancelable: true,
        });
        if (button.dispatchEvent(keydown)) calls.push(`key "${key}"`);
      }
      button.click();
    });

  // Act
  await render(true);
  await activate();
  const whileLoading = calls.splice(0);
  await render(false);
  await activate();

  // Assert
  assert.deepEqual(whileLoading, []);
  assert.deepEqual(calls, ['key "Enter"', 'key " "', 'click', 'submit']);
});
