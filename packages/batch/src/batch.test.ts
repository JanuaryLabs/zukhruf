import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { Output } from 'ai';
import { MockLanguageModelV4, MockProviderV4 } from 'ai/test';
import { z } from 'zod';

import type { BatchRequest } from './batch.ts';
import { LocalBatch } from './local-batch.ts';

describe('the batch types', () => {
  test('a batch request carries no tools, because a provider batch never runs one', () => {
    // Arrange, Act
    const request: BatchRequest = {
      id: 'q1',
      type: 'text',
      model: 'm',
      prompt: 'p',
      // @ts-expect-error a batch request has no tools
      tools: {},
    };

    // Assert
    assert.equal(request.id, 'q1');
  });

  test('a send needs an output, Output.text() for plain text', async () => {
    // Arrange
    const batch = new LocalBatch({
      provider: new MockProviderV4({ languageModels: {} }),
      model: 'm',
      concurrency: 1,
    });

    // Act
    const results = await Array.fromAsync(
      // @ts-expect-error output is required
      batch.send({ requests: [], signal: undefined }),
    );

    // Assert
    assert.deepEqual(results, []);
  });

  test('a result gives its output as unknown, and the caller narrows it with its schema', async () => {
    // Arrange
    const score = z.object({ score: z.number() });
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          m: new MockLanguageModelV4({
            doGenerate: async () => ({
              content: [{ type: 'text', text: '{"score":2}' }],
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: {
                inputTokens: {
                  total: 1,
                  noCache: 1,
                  cacheRead: undefined,
                  cacheWrite: undefined,
                },
                outputTokens: { total: 1, text: 1, reasoning: undefined },
              },
              warnings: [],
            }),
          }),
        },
      }),
      model: 'm',
      concurrency: 1,
    });

    // Act
    const [result] = await Array.fromAsync(
      batch.send({
        requests: [{ id: 'q1', type: 'text', model: 'm', prompt: 'p' }],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    assert.equal(result?.status, 'succeeded');
    assert.equal(result.outputError, undefined);
    // @ts-expect-error the output is unknown until the caller narrows it
    assert.equal(result.output.score, 2);
    assert.equal(score.parse(result.output).score, 2);
  });
});
