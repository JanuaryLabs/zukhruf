import assert from 'node:assert/strict';
import { test } from 'node:test';

import { OpenRouterBatch } from './openrouter/openrouter-batch.ts';
import { Route } from './route.ts';

// Building a batch API sends nothing; the route only holds it.
const api = new OpenRouterBatch({ apiKey: 'unused' });

void test('a route gives the provider options it was built with, so a caller reads them without sending a request', () => {
  // Arrange
  const providerOptions = { anthropic: { effort: 'low' } };

  // Act
  const route = new Route({ api, model: 'claude-haiku-5-5', providerOptions });

  // Assert
  assert.deepEqual(route.providerOptions, providerOptions);
});

void test('a route built without provider options gives none', () => {
  // Act
  const route = new Route({ api, model: 'claude-haiku-5-5' });

  // Assert
  assert.equal(route.providerOptions, undefined);
});
