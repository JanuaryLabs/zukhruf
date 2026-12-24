import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { test } from 'node:test';

import { act, createElement, createRef } from 'react';

import { input, nextFrame, press, typeInto } from '../testing/dom.ts';
import { reactDom } from '../testing/react-dom.ts';

test('inside a Base UI Dialog, Escape and an unchanged Enter leave focus on finalFocus, before any frame and after the frames settle', async () => {
  // Arrange: a real Base UI Dialog focuses its popup when focus falls to the
  // body, at once and again on the next frame.
  await using dom = await reactDom();
  const { Dialog } = await import('@base-ui/react/dialog');
  const { Editable } = await import('@zukhruf/ui');
  // Chrome blurs the focused element when it is removed, so focusout reaches
  // the dialog with focus on the body. happy-dom 21 does not, so removeChild
  // does what Chrome does for the calls of the blurs scope, and stays the
  // real one outside it.
  const { value: removeChild } = Object.getOwnPropertyDescriptors(
    Node.prototype,
  ).removeChild;
  assert.ok(removeChild, 'Node.prototype has its own removeChild');
  const blurs = new AsyncLocalStorage<true>();
  Object.defineProperty(Node.prototype, 'removeChild', {
    configurable: true,
    writable: true,
    value(this: Node, child: Node): Node {
      const active = document.activeElement;
      if (
        blurs.getStore() &&
        active instanceof HTMLElement &&
        child.contains(active)
      ) {
        active.blur();
      }
      return removeChild.call(this, child);
    },
  });
  await blurs.run(true, async () => {
    await using root = dom.createRoot();
    const finalFocus = createRef<HTMLAnchorElement>();
    const where = () => {
      const active = document.activeElement;
      if (active === finalFocus.current) return 'row';
      if (active === document.body) return 'body';
      if (active === null) return null;
      return active.id === '' ? active.tagName : active.id;
    };
    const focusAfter = async (key: string, text?: string) => {
      await act(async () => {
        root.render(
          createElement(
            Dialog.Root,
            { open: true },
            createElement(
              Dialog.Portal,
              null,
              createElement(
                Dialog.Popup,
                { id: 'popup' },
                createElement(Dialog.Title, null, 'Questions'),
                createElement('a', { ref: finalFocus, href: '#row' }, 'Row'),
                createElement(Editable, {
                  key: `${key}-${text ?? 'unchanged'}`,
                  value: 'Draft',
                  finalFocus,
                  onValueCommit: async () => undefined,
                  children: [
                    createElement(Editable.Preview, {
                      key: 'preview',
                      'aria-label': 'Rename',
                    }),
                    createElement(Editable.Input, {
                      key: 'input',
                      'aria-label': 'Title',
                    }),
                  ],
                }),
              ),
            ),
          ),
        );
      });
      for (let frame = 0; frame < 3; frame++) await act(nextFrame);
      await act(async () =>
        document
          .querySelector<HTMLButtonElement>('[aria-label="Rename"]')
          ?.click(),
      );
      for (let frame = 0; frame < 3; frame++) await act(nextFrame);
      if (text !== undefined) await act(async () => typeInto(input(), text));
      await act(async () => press(input(), key));
      const beforeFrame = where();
      for (let frame = 0; frame < 3; frame++) await act(nextFrame);
      return { beforeFrame, settled: where() };
    };

    // Act
    const afterEscape = await focusAfter('Escape', 'Changed');
    const afterUnchangedEnter = await focusAfter('Enter');

    // Assert
    assert.deepEqual(
      { afterEscape, afterUnchangedEnter },
      {
        afterEscape: { beforeFrame: 'row', settled: 'row' },
        afterUnchangedEnter: { beforeFrame: 'row', settled: 'row' },
      },
    );
  });
});
