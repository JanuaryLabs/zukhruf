import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { test } from '@zukhruf/parameterized-test';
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

test('a consumer imports each subpath by its package name, the package declares ai for /calls, @opentelemetry/api is an optional peer for /opentelemetry, and mssql is an optional peer for /sqlserver', async () => {
  // Act
  const result = await run(`
    const root = await import('@zukhruf/model-middleware');
    const { SqliteModelCacheStore } = await import('@zukhruf/model-middleware/sqlite');
    const { SqlServerModelCacheStore } = await import('@zukhruf/model-middleware/sqlserver');
    const calls = await import('@zukhruf/model-middleware/calls');
    const opentelemetry = await import('@zukhruf/model-middleware/opentelemetry');
    const { default: manifest } = await import('@zukhruf/model-middleware/package.json', { with: { type: 'json' } });
    const store = new root.MemoryModelCacheStore();
    console.log(JSON.stringify({
      root: Object.keys(root).toSorted(),
      middlewares: [
        root.embeddingCacheMiddleware({ store }),
        root.rerankingCacheMiddleware({ store }),
        root.cacheMiddleware({ store }),
        root.decisionCacheMiddleware({ store }),
        root.imageCacheMiddleware({ store }),
        root.speechCacheMiddleware({ store }),
        root.transcriptionCacheMiddleware({ store }),
      ].map(({ specificationVersion }) => specificationVersion),
      sqlite: typeof SqliteModelCacheStore,
      sqlserver: typeof SqlServerModelCacheStore,
      calls: Object.keys(calls).toSorted(),
      opentelemetry: Object.keys(opentelemetry).toSorted(),
      dependencies: Object.keys(manifest.dependencies ?? {}),
      peerDependencies: manifest.peerDependencies,
      peerDependenciesMeta: manifest.peerDependenciesMeta,
    }));
  `);

  // Assert
  assert.deepEqual(result, {
    root: [
      'BudgetExceededError',
      'CoalescingWarning',
      'MemoryModelCacheStore',
      'UsageBudget',
      'budgetMiddleware',
      'cacheMiddleware',
      'coalescingMiddleware',
      'decisionBatchingMiddleware',
      'decisionBudgetMiddleware',
      'decisionCacheMiddleware',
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
      'embeddingBatchingMiddleware',
      'embeddingBudgetMiddleware',
      'embeddingCacheMiddleware',
      'embeddingInstructionMiddleware',
      'embeddingNormalizationMiddleware',
      'embeddingRateLimitMiddleware',
      'embeddingTimeoutMiddleware',
      'embeddingTruncationMiddleware',
      'embeddingValidationMiddleware',
      'emptyResponseMiddleware',
      'errorTranslationMiddleware',
      'fallbackMiddleware',
      'generateFromStreamMiddleware',
      'imageBudgetMiddleware',
      'imageCacheMiddleware',
      'imageCoalescingMiddleware',
      'imageFallbackMiddleware',
      'imageRateLimitMiddleware',
      'imageTelemetryMiddleware',
      'imageTimeoutMiddleware',
      'instructionMiddleware',
      'jsonInstructionMiddleware',
      'overrideDecisionSettingsMiddleware',
      'overrideEmbeddingSettingsMiddleware',
      'overrideExtractionSettingsMiddleware',
      'overrideImageSettingsMiddleware',
      'overrideRerankingSettingsMiddleware',
      'overrideSettingsMiddleware',
      'overrideSpeechSettingsMiddleware',
      'overrideTranscriptionSettingsMiddleware',
      'rateLimitMiddleware',
      'rerankingBatchingMiddleware',
      'rerankingBudgetMiddleware',
      'rerankingCacheMiddleware',
      'rerankingInstructionMiddleware',
      'rerankingRateLimitMiddleware',
      'rerankingRequestSplitMiddleware',
      'rerankingTimeoutMiddleware',
      'rerankingTruncationMiddleware',
      'rerankingValidationMiddleware',
      'speechBudgetMiddleware',
      'speechCacheMiddleware',
      'speechCoalescingMiddleware',
      'speechFallbackMiddleware',
      'speechRateLimitMiddleware',
      'speechTimeoutMiddleware',
      'timeoutMiddleware',
      'transcriptionBudgetMiddleware',
      'transcriptionCacheMiddleware',
      'transcriptionCoalescingMiddleware',
      'transcriptionFallbackMiddleware',
      'transcriptionRateLimitMiddleware',
      'transcriptionTimeoutMiddleware',
      'unavailableDecisionModel',
      'unavailableEmbeddingModel',
      'unavailableImageModel',
      'unavailableLanguageModel',
      'unavailableRerankingModel',
      'unavailableSpeechModel',
      'unavailableTranscriptionModel',
      'wrapDecisionModel',
      'wrapExtractionModel',
      'wrapRerankingModel',
      'wrapSpeechModel',
      'wrapTranscriptionModel',
    ],
    middlewares: ['v4', 'v4', 'v4', 'v4', 'v4', 'v4', 'v4'],
    sqlite: 'function',
    sqlserver: 'function',
    calls: ['embedEach', 'rerankEach'],
    opentelemetry: ['imageOpenTelemetryMiddleware'],
    dependencies: [
      '@ai-sdk/provider',
      '@ai-sdk/provider-utils',
      '@zukhruf/async',
      '@zukhruf/schema-drift',
      '@zukhruf/single-flight',
      '@zukhruf/sql',
      'ai',
      'dataloader',
    ],
    peerDependencies: {
      '@opentelemetry/api': '^1.9.0',
      '@types/mssql': '^12.3.2',
      mssql: '^12.8.5',
    },
    peerDependenciesMeta: {
      '@opentelemetry/api': { optional: true },
      '@types/mssql': { optional: true },
      mssql: { optional: true },
    },
  });
});

void test.each(
  [
    {
      name: 'the built root and store subpaths import only node built-ins, @ai-sdk/provider for APICallError, @ai-sdk/provider-utils, @zukhruf/async, @zukhruf/single-flight and its /memory, dataloader, the paths of @zukhruf/schema-drift and @zukhruf/sql and its own files at run time',
      folder: [],
      found: 'node:crypto',
      allowed: (specifier: string) =>
        specifier.startsWith('node:') ||
        specifier === '@ai-sdk/provider' ||
        specifier === '@ai-sdk/provider-utils' ||
        specifier === '@zukhruf/async' ||
        specifier === '@zukhruf/single-flight' ||
        specifier === '@zukhruf/single-flight/memory' ||
        specifier === 'dataloader' ||
        specifier.startsWith('@zukhruf/schema-drift/') ||
        specifier.startsWith('@zukhruf/sql/'),
    },
    {
      name: 'the built /calls subpath imports only ai, @ai-sdk/provider for APICallError and its own files at run time',
      folder: ['calls'],
      found: 'ai',
      allowed: (specifier: string) =>
        specifier === 'ai' || specifier === '@ai-sdk/provider',
    },
    {
      name: 'the built /opentelemetry subpath imports only @opentelemetry/api, @ai-sdk/provider for APICallError, the image metadata of the root and its own files at run time',
      folder: ['opentelemetry'],
      found: '@opentelemetry/api',
      allowed: (specifier: string) =>
        specifier === '@opentelemetry/api' ||
        specifier === '@ai-sdk/provider' ||
        specifier === '../image-telemetry.js',
    },
  ],
  ({ name, folder, found, allowed }) =>
    test(name, async () => {
      // Arrange
      const dist = join(import.meta.dirname, '..', 'dist', ...folder);
      const files = (await readdir(dist)).filter((file) =>
        file.endsWith('.js'),
      );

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
      assert.ok(specifiers.has(found), `the scan found no import of ${found}`);
      assert.deepEqual(
        [...specifiers].filter(
          (specifier) => !specifier.startsWith('./') && !allowed(specifier),
        ),
        [],
      );
    }),
);

test('a host that installs no mssql imports /sqlite and keeps a value in its store, so the SQLite entry never loads the SQL Server driver', async () => {
  // Act
  const result = await run(`
    import { registerHooks } from 'node:module';
    import { DatabaseSync } from 'node:sqlite';
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === 'mssql' || specifier.startsWith('mssql/'))
          throw Object.assign(new Error("Cannot find package 'mssql'"), { code: 'ERR_MODULE_NOT_FOUND' });
        return nextResolve(specifier, context);
      },
    });
    const { SqliteModelCacheStore } = await import('@zukhruf/model-middleware/sqlite');
    const database = new DatabaseSync(':memory:');
    SqliteModelCacheStore.declaration('model_cache').apply(database, { rows: 'replace' });
    const store = new SqliteModelCacheStore({ database, table: 'model_cache' });
    await store.set(new Map([['k', new Uint8Array([1, 2, 3])]]));
    const kept = await store.get(['k']);
    console.log(JSON.stringify([...kept.get('k')]));
  `);

  // Assert
  assert.deepEqual(result, [1, 2, 3]);
});
