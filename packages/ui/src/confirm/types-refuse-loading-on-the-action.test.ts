import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ComponentProps } from 'react';

import type { Confirm as ConfirmType } from '@zukhruf/ui';

test('the types take loading on Confirm and refuse it on Confirm.Action', () => {
  type RootProps = ComponentProps<typeof ConfirmType>;
  type ActionProps = ComponentProps<typeof ConfirmType.Action>;

  const accepted: unknown[] = [
    { loading: true } satisfies RootProps,
    { variant: 'destructive', delay: 0 } satisfies ActionProps,
  ];
  const refused: unknown[] = [
    // @ts-expect-error the root gives the loading of the action
    { loading: true } satisfies ActionProps,
  ];

  assert.equal(accepted.length, 2);
  assert.equal(refused.length, 1);
});
