import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { calcPrice } from '@pydantic/genai-prices';

import { ModelPrices, UnknownPriceError } from './index.ts';

describe('ModelPrices', () => {
  test('prices a language model usage as genai-prices does', () => {
    const prices = new ModelPrices({});

    const cost = prices.cost({
      provider: 'anthropic.messages',
      model: 'claude-haiku-4-5',
      usage: {
        inputTokens: 1_200,
        inputTokenDetails: {
          noCacheTokens: 700,
          cacheReadTokens: 300,
          cacheWriteTokens: 200,
        },
        outputTokens: 400,
        outputTokenDetails: { textTokens: 400, reasoningTokens: 0 },
        totalTokens: 1_600,
      },
    });

    const expected = calcPrice(
      {
        input_tokens: 1_200,
        cache_read_tokens: 300,
        cache_write_tokens: 200,
        output_tokens: 400,
      },
      'claude-haiku-4-5',
      { providerId: 'anthropic', priceContext: {} },
    );
    assert.ok(expected);
    assert.deepEqual(cost, {
      input_price: expected.input_price,
      output_price: expected.output_price,
      total_price: expected.total_price,
    });
  });

  test('prices an embedding usage by its tokens as input tokens', () => {
    const prices = new ModelPrices({});

    const cost = prices.cost({
      provider: 'openai.embedding',
      model: 'text-embedding-3-small',
      usage: { tokens: 5_000 },
    });

    const expected = calcPrice(
      { input_tokens: 5_000 },
      'text-embedding-3-small',
      {
        providerId: 'openai',
        priceContext: {},
      },
    );
    assert.ok(expected);
    assert.ok(cost.total_price > 0);
    assert.deepEqual(cost, {
      input_price: expected.input_price,
      output_price: expected.output_price,
      total_price: expected.total_price,
    });
  });

  test('throws UnknownPriceError naming the provider and model', () => {
    const prices = new ModelPrices({});

    assert.throws(
      () =>
        prices.cost({
          provider: 'openai.embedding',
          model: 'no-such-model',
          usage: { tokens: 1 },
        }),
      (error: unknown) =>
        error instanceof UnknownPriceError &&
        error.provider === 'openai' &&
        error.model === 'no-such-model',
    );
  });

  test('prices the batch context lower than the standard one', () => {
    const standard = new ModelPrices({});
    const batch = new ModelPrices({ processing: 'batch' });
    const call = {
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
      usage: { tokens: 1_000_000 },
    };

    const standardCost = standard.cost(call);
    const batchCost = batch.cost(call);

    assert.ok(batchCost.total_price < standardCost.total_price);
  });
});
