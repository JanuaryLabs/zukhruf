import assert from 'node:assert/strict';
import { test } from 'node:test';

import { FieldCollapse, InnerHits, MaxScore, SumScore } from './index.ts';

test('the keys of a FieldCollapse hold its field and its null policy, collapse when absent, and the keys of the grouping it collapses', () => {
  // Arrange
  const bySource = new FieldCollapse({ field: 'source' });

  // Act
  const chained = new FieldCollapse({
    field: 'metadata.lang',
    nullPolicy: 'expand',
    over: bySource,
  });

  // Assert
  assert.deepEqual(bySource.keys, { field: 'source', nullPolicy: 'collapse' });
  assert.deepEqual(chained.keys, {
    field: 'metadata.lang',
    nullPolicy: 'expand',
    over: { field: 'source', nullPolicy: 'collapse' },
  });
});

test('the keys of an InnerHits are those of the grouping it decorates and the shape of its members: the total only for size 0, the hits for another size', () => {
  // Arrange
  const bySource = new FieldCollapse({ field: 'source' });

  // Act
  const members = new InnerHits({ over: bySource });
  const totals = new InnerHits({ over: bySource, size: 0 });

  // Assert
  assert.deepEqual(members.keys, {
    field: 'source',
    nullPolicy: 'collapse',
    innerHits: 'hits',
  });
  assert.deepEqual(totals.keys, {
    field: 'source',
    nullPolicy: 'collapse',
    innerHits: 'total',
  });
});

test('a FieldCollapse holds the group score it is given, and a MaxScore when it is given none', () => {
  // Arrange
  const sum = new SumScore();

  // Act
  const summed = new FieldCollapse({ field: 'source', groupScore: sum });
  const best = new FieldCollapse({ field: 'source' });

  // Assert
  assert.equal(summed.groupScore, sum);
  assert.ok(best.groupScore instanceof MaxScore);
});
