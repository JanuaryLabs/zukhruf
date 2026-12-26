import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ConfirmDialogProps } from '@zukhruf/ui';

test('the types refuse a ConfirmDialog with no confirmLabel', () => {
  const withoutLabel = {
    open: true,
    onOpenChange: () => undefined,
    title: 'Delete vendor?',
    description: 'Linked invoices are kept.',
    onConfirm: () => undefined,
  };

  const accepted: unknown[] = [
    { ...withoutLabel, confirmLabel: 'Delete' } satisfies ConfirmDialogProps,
  ];
  const refused: unknown[] = [
    // @ts-expect-error confirmLabel names the action, so it has no default
    withoutLabel satisfies ConfirmDialogProps,
  ];

  assert.equal(accepted.length, 1);
  assert.equal(refused.length, 1);
});
