import assert from 'node:assert/strict';
import { test } from 'node:test';

import { StreamDays } from './daily.ts';

const article = (id: string, day: string, label: true | null | undefined) => ({
  id,
  publishedAt: new Date(`${day}T00:00:00Z`),
  text: '',
  label,
  narrow: false,
  broad: false,
});

test('daily recall counts the strict relevant articles of each day, and an ambiguous article is neither relevant nor wrong', () => {
  const days = new StreamDays([
    article('a', '2025-04-01', true),
    article('b', '2025-04-01', true),
    article('amb', '2025-04-01', null),
    article('x', '2025-04-01', undefined),
    article('c', '2025-04-02', true),
    article('y', '2025-04-02', undefined),
    article('z', '2025-04-03', undefined),
  ]);
  const shown = new Map([
    ['2025-04-01', ['a', 'amb']],
    ['2025-04-02', ['y']],
    ['2025-04-03', []],
  ]);

  const scores = days.scores((day) => shown.get(day) ?? []);

  // Recall: d1 1/2, d2 0/1. Precision: d1 1/1 (amb left out), d2 0/1.
  assert.deepEqual(scores, {
    recall: 0.25,
    precision: 0.5,
    emptyDays: 1 / 3,
    missedDays: 0.5,
  });
});
