import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { Command, ExitError } from '@zukhruf/process';

/**
 * A consumer imports the package by its name, so this test does too: a child
 * process resolves each path through the exports of package.json, the way an
 * installed copy resolves it.
 */
const run = async (source: string): Promise<unknown> => {
  const consumer = await new Command(
    process.execPath,
    ['--input-type=module', '--eval', source],
    { env: process.env, clock: globalThis },
  ).run();
  if (consumer.exitCode !== 0) throw new ExitError('the consumer', consumer);
  return JSON.parse(consumer.stdout);
};

test('a consumer imports each subpath by its package name, and the package has no runtime dependency on ai', async () => {
  // Act
  const result = await run(`
    const root = await import('@zukhruf/model-middleware');
    const { SqliteModelCacheStore } = await import('@zukhruf/model-middleware/sqlite');
    const { SqlServerModelCacheStore } = await import('@zukhruf/model-middleware/sqlserver');
    const { default: manifest } = await import('@zukhruf/model-middleware/package.json', { with: { type: 'json' } });
    const store = new root.MemoryModelCacheStore();
    console.log(JSON.stringify({
      root: Object.keys(root).toSorted(),
      middlewares: [
        root.embeddingCacheMiddleware({ store }),
        root.rerankingCacheMiddleware({ store }),
        root.cacheMiddleware({ store }),
      ].map(({ specificationVersion }) => specificationVersion),
      sqlite: typeof SqliteModelCacheStore,
      sqlserver: typeof SqlServerModelCacheStore,
      dependencies: Object.keys(manifest.dependencies ?? {}),
    }));
  `);

  // Assert
  assert.deepEqual(result, {
    root: [
      'BudgetExceededError',
      'MemoryModelCacheStore',
      'UsageBudget',
      'budgetMiddleware',
      'cacheMiddleware',
      'decisionBatchingMiddleware',
      'decisionBudgetMiddleware',
      'decisionFallbackMiddleware',
      'decisionRateLimitMiddleware',
      'decisionTimeoutMiddleware',
      'decisionTruncationMiddleware',
      'defaultDecisionSettingsMiddleware',
      'defaultExtractionSettingsMiddleware',
      'defaultImageSettingsMiddleware',
      'defaultRerankingSettingsMiddleware',
      'defaultSpeechSettingsMiddleware',
      'defaultTranscriptionSettingsMiddleware',
      'embeddingBudgetMiddleware',
      'embeddingCacheMiddleware',
      'embeddingInstructionMiddleware',
      'embeddingNormalizationMiddleware',
      'embeddingRateLimitMiddleware',
      'embeddingTimeoutMiddleware',
      'embeddingTruncationMiddleware',
      'embeddingValidationMiddleware',
      'fallbackMiddleware',
      'generateFromStreamMiddleware',
      'imageBudgetMiddleware',
      'imageFallbackMiddleware',
      'imageRateLimitMiddleware',
      'imageTimeoutMiddleware',
      'jsonInstructionMiddleware',
      'rateLimitMiddleware',
      'rerankingBudgetMiddleware',
      'rerankingCacheMiddleware',
      'rerankingInstructionMiddleware',
      'rerankingRateLimitMiddleware',
      'rerankingRequestSplitMiddleware',
      'rerankingTimeoutMiddleware',
      'rerankingTruncationMiddleware',
      'rerankingValidationMiddleware',
      'speechBudgetMiddleware',
      'speechFallbackMiddleware',
      'speechRateLimitMiddleware',
      'speechTimeoutMiddleware',
      'timeoutMiddleware',
      'transcriptionBudgetMiddleware',
      'transcriptionFallbackMiddleware',
      'transcriptionRateLimitMiddleware',
      'transcriptionTimeoutMiddleware',
      'wrapDecisionModel',
      'wrapExtractionModel',
      'wrapRerankingModel',
      'wrapSpeechModel',
      'wrapTranscriptionModel',
    ],
    middlewares: ['v4', 'v4', 'v4'],
    sqlite: 'function',
    sqlserver: 'function',
    dependencies: [
      '@ai-sdk/provider',
      '@ai-sdk/provider-utils',
      '@zukhruf/async',
      '@zukhruf/schema-drift',
      '@zukhruf/sql',
      'dataloader',
    ],
  });
});

test('the built package imports only node built-ins, @ai-sdk/provider for APICallError, @ai-sdk/provider-utils, @zukhruf/async, dataloader, the paths of @zukhruf/schema-drift and @zukhruf/sql and its own files at run time', async () => {
  // Arrange
  const dist = join(import.meta.dirname, '..', 'dist');
  const files = (await readdir(dist)).filter((file) => file.endsWith('.js'));

  // Act
  const specifiers = new Set<string>();
  for (const file of files) {
    const source = await readFile(join(dist, file), 'utf8');
    for (const match of source.matchAll(
      /\b(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g,
    ))
      specifiers.add(match[1] ?? '');
  }

  // Assert
  assert.ok(specifiers.has('node:crypto'), 'the scan found no imports');
  assert.deepEqual(
    [...specifiers].filter(
      (specifier) =>
        !specifier.startsWith('node:') &&
        !specifier.startsWith('./') &&
        specifier !== '@ai-sdk/provider' &&
        specifier !== '@ai-sdk/provider-utils' &&
        specifier !== '@zukhruf/async' &&
        specifier !== 'dataloader' &&
        !specifier.startsWith('@zukhruf/schema-drift/') &&
        !specifier.startsWith('@zukhruf/sql/'),
    ),
    [],
  );
});
