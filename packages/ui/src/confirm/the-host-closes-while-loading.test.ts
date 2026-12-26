import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';
import { act, createElement, createRef } from 'react';

import { nextFrame } from '../testing/dom.ts';
import { reactDom } from '../testing/react-dom.ts';

test('while loading, the host closes a controlled dialog with open and an uncontrolled one with the close of actionsRef', async () => {
  // Arrange
  await using dom = await reactDom();
  const { AlertDialog } = await import('@base-ui/react/alert-dialog');
  const { ClockProvider, Confirm } = await import('@zukhruf/ui');
  const clock = createClock();
  await using root = dom.createRoot();
  const actionsRef = createRef<{ close: () => void; unmount: () => void }>();
  const render = (props: { open: boolean } | { defaultOpen: boolean }) =>
    act(async () => {
      root.render(
        createElement(ClockProvider, {
          clock,
          children: createElement(
            Confirm,
            {
              key: 'open' in props ? 'controlled' : 'uncontrolled',
              ...props,
              actionsRef,
              loading: true,
            },
            createElement(
              AlertDialog.Portal,
              null,
              createElement(
                AlertDialog.Popup,
                null,
                createElement(AlertDialog.Title, null, 'Delete vendor?'),
              ),
            ),
          ),
        }),
      );
    });
  const isOpen = () =>
    document.querySelector('[role="alertdialog"][data-open]') !== null;

  // Act
  await render({ open: true });
  const controlledBefore = isOpen();
  await render({ open: false });
  for (let frame = 0; frame < 3; frame++) await act(nextFrame);
  const controlledAfter = isOpen();
  await render({ defaultOpen: true });
  const uncontrolledBefore = isOpen();
  await act(async () => actionsRef.current?.close());
  for (let frame = 0; frame < 3; frame++) await act(nextFrame);
  const uncontrolledAfter = isOpen();

  // Assert
  assert.deepEqual(
    {
      controlledBefore,
      controlledAfter,
      uncontrolledBefore,
      uncontrolledAfter,
    },
    {
      controlledBefore: true,
      controlledAfter: false,
      uncontrolledBefore: true,
      uncontrolledAfter: false,
    },
  );
});
