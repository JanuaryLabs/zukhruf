import assert from 'node:assert/strict';
import { test } from 'node:test';

import { act, createElement } from 'react';

import { input, nextFrame, typeInto } from '../testing/dom.ts';
import { reactDom } from '../testing/react-dom.ts';

test('a blur in the first frame after opening does not commit, and a blur after it commits', async () => {
  // Arrange
  await using dom = await reactDom();
  const { Editable } = await import('@zukhruf/ui');
  const commits: string[] = [];
  await using root = dom.createRoot();
  await act(async () => {
    root.render(
      createElement(Editable, {
        value: 'Draft',
        onValueCommit: async (next: string) => {
          commits.push(next);
        },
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
    );
  });

  // Act: a synchronous act runs no frame, so the blur lands in the first
  // frame after the click.
  act(() => document.querySelector('button')?.click());
  act(() => typeInto(input(), 'Changed'));
  act(() => input().blur());
  const afterEarlyBlur = [...commits];
  await act(nextFrame);
  await act(async () => input().blur());

  // Assert
  assert.deepEqual(afterEarlyBlur, []);
  assert.deepEqual(commits, ['Changed']);
});
