import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { Concept } from '../concept.ts';
import { type Namespace, RECOMMENDED } from '../presets.ts';

// The overrides check reads where each preset applies from the types: these
// tests pass when the package type-checks.
describe('where a preset applies', () => {
  test('a concept that does not say where its config applies does not compile', () => {
    // Arrange
    const untyped = { name: 'example', rules: {}, config: () => [] };

    // Act
    // @ts-expect-error the check could not tell whether a host may scope zukhruf/example
    const concept: Concept = untyped;

    // Assert
    assert.equal(Object.hasOwn(concept, 'applies'), false);
  });

  test('a plugin whose namespace Namespace does not list does not compile', () => {
    // Arrange, Act
    const meta = {
      name: '@zukhruf/eslint/other',
      // @ts-expect-error the check would not know where other/recommended applies
      namespace: 'other' satisfies Namespace,
    };

    // Assert
    assert.equal(Object.hasOwn(RECOMMENDED, meta.namespace), false);
  });
});
