import assert from 'node:assert/strict';
import { once } from 'node:events';
import { type LookupFunction, connect, isIP } from 'node:net';
import { inspect } from 'node:util';

import {
  GatewayAuthenticationError,
  GatewayRateLimitError,
  createGateway,
} from '@ai-sdk/gateway';
import {
  APICallError,
  EmptyResponseBodyError,
  InvalidArgumentError,
  type LanguageModelV4GenerateResult,
  type LanguageModelV4StreamPart,
  LoadAPIKeyError,
  LoadSettingError,
  NoSuchModelError,
  TypeValidationError,
} from '@ai-sdk/provider';
import {
  createJsonResponseHandler,
  createStatusCodeErrorResponseHandler,
  postJsonToApi,
} from '@ai-sdk/provider-utils';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { test } from '@testrig/parameterized';
import {
  NoObjectGeneratedError,
  Output,
  RetryError,
  StreamProviderError,
  createProviderRegistry,
  embed,
  embedMany,
  generateText,
  jsonSchema,
  simulateReadableStream,
  streamText,
  wrapLanguageModel,
} from 'ai';
import { MockEmbeddingModelV4, MockLanguageModelV4 } from 'ai/test';

import { Latch } from '@zukhruf/async';
import { report } from '@zukhruf/errors';
import { TestClock } from '@zukhruf/testing/clock';

import { timeoutMiddleware } from '../index.ts';
import { ModelCallError, modelCallError } from './index.ts';

/** What an AI SDK error holds beside its message, each under a word to search. */
const SECRETS = {
  url: 'https://URL-SECRET.test',
  requestBodyValues: { prompt: 'PROMPT-SECRET' },
  responseHeaders: { 'x-request': 'HEADER-SECRET', 'retry-after-ms': '0' },
  responseBody: 'BODY-SECRET',
  data: { detail: 'DATA-SECRET' },
  cause: new Error('CAUSE-SECRET'),
};

const apiCallError = (statusCode?: number, message = 'slow down') =>
  new APICallError({
    ...SECRETS,
    message,
    ...(statusCode !== undefined && { statusCode }),
  });

/** A gateway whose server gives `answer`, with no network. */
const gatewayOver = (answer: () => Promise<Response>) =>
  createGateway({ apiKey: 'KEY-SECRET', fetch: answer });

const gatewayAnswer = (status: number, type: string) => async () =>
  Response.json({ error: { message: 'slow down', type } }, { status });

/** What `run` rejects with. */
async function rejection(run: () => PromiseLike<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error('the call did not fail');
}

/** Each string that is reachable from a value by its own properties. */
function reachable(value: unknown, seen = new Set<unknown>()): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value !== 'object' || value === null || seen.has(value)) return [];
  seen.add(value);
  return Reflect.ownKeys(value).flatMap((key) =>
    reachable(Reflect.get(value, key), seen),
  );
}

void test.each(
  [
    {
      name: 'an APICallError with a status is a refusal with that status',
      error: apiCallError(401, 'invalid x-api-key'),
      failure: { kind: 'refused', statusCode: 401 },
      message: 'The model call failed with HTTP 401: invalid x-api-key',
    },
    {
      name: 'an APICallError with a status of 400, the lowest refusal',
      error: apiCallError(400, 'Your credit balance is too low'),
      failure: { kind: 'refused', statusCode: 400 },
      message:
        'The model call failed with HTTP 400: Your credit balance is too low',
    },
    {
      name: 'an APICallError with an empty message still says its status',
      error: apiCallError(502, ''),
      failure: { kind: 'refused', statusCode: 502 },
      message: 'The model call failed with HTTP 502',
    },
    {
      name: 'an APICallError with no status got no answer',
      error: apiCallError(undefined, 'Cannot connect to API: ECONNREFUSED'),
      failure: { kind: 'no-answer' },
      message:
        'The model call got no answer: Cannot connect to API: ECONNREFUSED',
    },
    {
      name: 'a retryable APICallError of status 200, whose connection broke in the body, got no answer',
      error: new APICallError({
        ...SECRETS,
        message: 'Failed to process successful response',
        statusCode: 200,
        isRetryable: true,
      }),
      failure: { kind: 'no-answer' },
      message:
        'The model call got no answer: Failed to process successful response',
    },
    {
      name: 'an APICallError of status 408 that a server sent is a refusal',
      error: apiCallError(408, 'Request timeout'),
      failure: { kind: 'refused', statusCode: 408 },
      message: 'The model call failed with HTTP 408: Request timeout',
    },
    {
      name: 'a StreamProviderError with a status is a refusal',
      error: new StreamProviderError({
        message: 'Overloaded',
        statusCode: 529,
        data: SECRETS.data,
        cause: SECRETS.cause,
      }),
      failure: { kind: 'refused', statusCode: 529 },
      message: 'The model call failed with HTTP 529: Overloaded',
    },
    {
      name: 'a gateway error is a refusal with its status',
      error: new GatewayRateLimitError({
        message: 'slow down',
        statusCode: 429,
        cause: SECRETS.cause,
      }),
      failure: { kind: 'refused', statusCode: 429 },
      message: 'The model call failed with HTTP 429: slow down',
    },
    {
      name: 'a LoadAPIKeyError is a call that is not configured, and its message names the variable',
      error: new LoadAPIKeyError({
        message: 'Set the ANTHROPIC_API_KEY environment variable.',
      }),
      failure: { kind: 'not-configured' },
      message: 'Set the ANTHROPIC_API_KEY environment variable.',
    },
    {
      name: 'a LoadSettingError is a call that is not configured',
      error: new LoadSettingError({ message: 'Azure resource name missing.' }),
      failure: { kind: 'not-configured' },
      message: 'Azure resource name missing.',
    },
    {
      name: 'a NoSuchModelError names the model id',
      error: new NoSuchModelError({
        modelId: 'gpt-0',
        modelType: 'languageModel',
      }),
      failure: { kind: 'no-such-model', modelId: 'gpt-0' },
      message: 'No such languageModel: gpt-0',
    },
    {
      name: 'an APICallError of another copy of the AI SDK, which only its marker shows',
      error: Object.assign(new Error('slow down'), {
        [Symbol.for('vercel.ai.error.AI_APICallError')]: true,
        statusCode: 429,
        isRetryable: true,
      }),
      failure: { kind: 'refused', statusCode: 429 },
      message: 'The model call failed with HTTP 429: slow down',
    },
  ],
  ({ name, error, failure, message }) =>
    test(`${name}, and nothing else of the error is in the ModelCallError`, () => {
      // Act
      const failed = modelCallError(error);

      // Assert
      assert.ok(failed instanceof ModelCallError);
      assert.deepEqual(failed.failure, failure);
      assert.deepEqual(report(failed), { kind: 'operational', message });
      assert.equal('cause' in failed, false);
      for (const text of [
        ...reachable(failed),
        inspect(failed, { depth: Infinity, showHidden: true }),
      ])
        assert.doesNotMatch(text, /SECRET/);
    }),
);

void test.each(['maxRetriesExceeded', 'errorNotRetryable'] as const, (reason) =>
  test(`a RetryError of the reason ${reason} is judged by its last error: a refusal is that refusal, and a TypeError is no failed model call`, () => {
    // Arrange
    const retried = (last: unknown) =>
      new RetryError({
        message: 'Failed after 2 attempts.',
        reason,
        errors: [apiCallError(503), last],
      });

    // Act
    const refused = modelCallError(retried(apiCallError(429)));
    const bug = modelCallError(retried(new TypeError('bug')));

    // Assert
    assert.deepEqual(refused?.failure, { kind: 'refused', statusCode: 429 });
    assert.equal(
      refused.message,
      'The model call failed with HTTP 429: slow down',
    );
    assert.equal(bug, undefined);
  }),
);

void test.each(
  [
    {
      name: 'an InvalidArgumentError, a bug of the caller',
      error: new InvalidArgumentError({ argument: 'n', message: 'n is 0' }),
    },
    {
      name: 'a NoObjectGeneratedError, an answer of the model',
      error: new NoObjectGeneratedError({
        message: 'No object generated.',
        text: 'no',
        response: { id: '1', timestamp: new Date(0), modelId: 'm' },
        usage: {
          inputTokens: 1,
          inputTokenDetails: {
            noCacheTokens: 1,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
          outputTokens: 1,
          outputTokenDetails: { textTokens: 1, reasoningTokens: 0 },
          totalTokens: 2,
        },
        finishReason: 'stop',
      }),
    },
    {
      name: 'a TypeValidationError',
      error: new TypeValidationError({ value: 1, cause: new Error('shape') }),
    },
    {
      name: 'an APICallError of status 200 that is not retryable, an answer that the SDK cannot read',
      error: new APICallError({
        message: 'Invalid JSON response',
        cause: SECRETS.cause,
        statusCode: 200,
        responseHeaders: SECRETS.responseHeaders,
        responseBody: SECRETS.responseBody,
        url: SECRETS.url,
        requestBodyValues: SECRETS.requestBodyValues,
      }),
    },
    {
      name: 'an APICallError of status 302 with data, a redirect that was not followed',
      error: apiCallError(302, 'moved'),
    },
    {
      name: 'an abort',
      error: new DOMException('This operation was aborted', 'AbortError'),
    },
    {
      name: 'a timeout of an AbortSignal',
      error: new DOMException('timed out', 'TimeoutError'),
    },
    { name: 'a TypeError', error: new TypeError('bug') },
    { name: 'a string', error: 'refused' },
    { name: 'undefined', error: undefined },
  ],
  ({ name, error }: { name: string; error: unknown }) =>
    test(`${name} is no failed model call`, () => {
      assert.equal(modelCallError(error), undefined);
    }),
);

void test('a ModelCallError comes back as it is, also as the last error of a RetryError', () => {
  // Arrange
  const failed = new ModelCallError({ kind: 'not-configured' }, 'no key');

  // Act
  const again = modelCallError(failed);
  const retried = modelCallError(
    new RetryError({
      message: 'Failed after 2 attempts.',
      reason: 'errorNotRetryable',
      errors: [apiCallError(429), failed],
    }),
  );

  // Assert
  assert.equal(again, failed);
  assert.equal(retried, failed);
});

void test('outside generateText a 429 is sent three times before it is a refusal', async () => {
  // Arrange
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      throw apiCallError(429);
    },
  });

  // Act
  const error = await rejection(() => generateText({ model, prompt: 'hi' }));

  // Assert
  assert.equal(model.doGenerateCalls.length, 3);
  assert.deepEqual(modelCallError(error)?.failure, {
    kind: 'refused',
    statusCode: 429,
  });
});

void test('a provider that a registry does not have is no such model', async () => {
  // Arrange
  const registry = createProviderRegistry({});

  // Act
  const error = await rejection(async () =>
    // @ts-expect-error the registry is empty, so its type takes no id
    registry.languageModel('openai:gpt-5-mini'),
  );

  // Assert
  assert.equal(modelCallError(error)?.failure.kind, 'no-such-model');
});

void test.each(
  [
    {
      name: 'answers 429',
      fetch: gatewayAnswer(429, 'rate_limit_exceeded'),
      failure: { kind: 'refused', statusCode: 429 },
    },
    {
      name: 'answers 401',
      fetch: gatewayAnswer(401, 'authentication_error'),
      failure: { kind: 'refused', statusCode: 401 },
    },
    {
      name: 'answers 200 with an error',
      fetch: gatewayAnswer(200, 'rate_limit_exceeded'),
      failure: { kind: 'refused', statusCode: undefined },
    },
    {
      name: 'answers 502 with a page that is not its JSON',
      fetch: async () => new Response('<html>', { status: 502 }),
      failure: { kind: 'refused', statusCode: 502 },
    },
    {
      name: 'cannot be reached, which the gateway gives the status 500',
      fetch: async () => {
        throw new TypeError('fetch failed', {
          cause: new Error('connect ECONNREFUSED'),
        });
      },
      failure: { kind: 'no-answer' },
    },
    {
      name: 'sends no headers in time, which the gateway gives the status 408',
      fetch: async () => {
        throw Object.assign(new Error('Headers Timeout Error'), {
          code: 'UND_ERR_HEADERS_TIMEOUT',
        });
      },
      failure: { kind: 'no-answer' },
    },
    {
      name: 'is not asked, because a bug throws in fetch',
      fetch: async () => {
        throw new TypeError('bug');
      },
      failure: undefined,
    },
  ],
  ({ name, fetch, failure }) =>
    test(`an embedding call whose gateway ${name} gives ${failure?.kind ?? 'no failed model call'}`, async () => {
      // Arrange
      const model = gatewayOver(fetch).embeddingModel('openai/embed');

      // Act
      const error = await rejection(() =>
        embed({ model, value: 'PROMPT-SECRET', maxRetries: 0 }),
      );
      const failed = modelCallError(error);

      // Assert
      assert.deepEqual(failed?.failure, failure);
      for (const text of reachable(failed)) assert.doesNotMatch(text, /SECRET/);
    }),
);

void test('an embedding call whose gateway has no key gives not-configured, and the message names the variable', async () => {
  // Arrange
  const gateway = createGateway({ apiKey: async () => '' });
  const model = gateway.embeddingModel('openai/embed');

  // Act
  const error = await rejection(() => embed({ model, value: 'hi' }));

  // Assert
  assert.deepEqual(report(modelCallError(error)), {
    kind: 'operational',
    message:
      'The AI Gateway got no valid key: set the AI_GATEWAY_API_KEY environment variable.',
  });
});

/**
 * Keys that are made up, in the shapes that providers give. A key of `F` only
 * has no digit, and `noKnownShape` is short, so the rule for a long run of
 * letters and digits finds neither, and each other rule is alone in its test.
 */
const KEYS = {
  google: `AIza${'F'.repeat(35)}`,
  openai: `sk-proj-${'F'.repeat(24)}`,
  jwt: `eyJ${'F'.repeat(20)}.${'F'.repeat(20)}.${'F'.repeat(20)}`,
  noKnownShape: '0f'.repeat(12),
};

void test.each(
  [
    ...[
      'sk-',
      'sk_',
      'csk-',
      'gsk_',
      'xai-',
      'hf_',
      'dapi',
      'AIza',
      'AQ.',
      'vck_',
      'pplx-',
      'nvapi-',
      'r8_',
      'fw_',
      'pa-',
      'AKIA',
      'ASIA',
    ].map((prefix) => ({
      name: `16 characters after ${prefix}`,
      key: `${prefix}${'F'.repeat(16)}`,
    })),
    { name: '20 characters after ya29.', key: `ya29.${'F'.repeat(20)}` },
    { name: '32 hexadecimal digits', key: '0f3a9c1b'.repeat(4) },
    { name: '40 letters and digits', key: 'Ab3dEf7hJk'.repeat(4) },
    { name: '84 letters and digits', key: 'Ab3dEf7hJkLm'.repeat(7) },
    {
      name: '32 letters and digits whose only digit is the last',
      key: `${'F'.repeat(31)}0`,
    },
  ],
  ({ name, key }) =>
    test(`a key with no label becomes [redacted] in the message of a refusal: ${name}`, () => {
      // Act
      const failed = modelCallError(
        apiCallError(401, `The key ${key} is not valid`),
      );

      // Assert
      assert.equal(
        failed?.message,
        'The model call failed with HTTP 401: The key [redacted] is not valid',
      );
      assert.equal(inspect(failed).includes(key), false);
    }),
);

void test.each(
  [
    {
      name: "Google's message for a suspended key",
      key: KEYS.google,
      words: `Permission denied: Consumer 'api_key:${KEYS.google}' has been suspended.`,
      message:
        "The model call failed with HTTP 403: Permission denied: Consumer 'api_key:[redacted]' has been suspended.",
    },
    {
      name: 'a key that starts with AIza and has no label',
      key: KEYS.google,
      words: `The key ${KEYS.google} is suspended`,
      message:
        'The model call failed with HTTP 403: The key [redacted] is suspended',
    },
    {
      name: 'a key that starts with sk-',
      key: KEYS.openai,
      words: `Incorrect API key provided: ${KEYS.openai}.`,
      message:
        'The model call failed with HTTP 403: Incorrect API key provided: [redacted].',
    },
    {
      name: 'a bearer token',
      key: KEYS.noKnownShape,
      words: `Authorization "Bearer ${KEYS.noKnownShape}" is not valid`,
      message:
        'The model call failed with HTTP 403: Authorization "Bearer [redacted]" is not valid',
    },
    {
      name: 'a JWT',
      key: KEYS.jwt,
      words: `The token ${KEYS.jwt} expired`,
      message:
        'The model call failed with HTTP 403: The token [redacted] expired',
    },
    {
      name: 'a key of no known shape after its label',
      key: KEYS.noKnownShape,
      words: `Unknown X_API_KEY=${KEYS.noKnownShape}`,
      message:
        'The model call failed with HTTP 403: Unknown X_API_KEY=[redacted]',
    },
    {
      name: 'a key of no known shape in the query of a URL',
      key: KEYS.noKnownShape,
      words: `No route for https://p.test/v1?key=${KEYS.noKnownShape}&alt=sse`,
      message:
        'The model call failed with HTTP 403: No route for https://p.test/v1?key=[redacted]&alt=sse',
    },
    {
      name: 'a key that the length limit cuts',
      key: KEYS.google.slice(0, 20),
      words: `${'word '.repeat(68)}${KEYS.google}`,
      message: undefined,
    },
  ],
  ({ name, key, words, message }) =>
    test(`the message of a refusal keeps the words of the provider, and not the key in them: ${name}`, () => {
      // Act
      const failed = modelCallError(apiCallError(403, words));

      // Assert
      if (message !== undefined) assert.equal(failed?.message, message);
      for (const text of [
        ...reachable(failed),
        inspect(failed, { depth: Infinity, showHidden: true }),
      ])
        assert.equal(text.includes(key), false, text);
    }),
);

void test.each(
  [
    {
      name: 'a LoadAPIKeyError',
      error: new LoadAPIKeyError({ message: `Bad key ${KEYS.openai}` }),
      message: 'Bad key [redacted]',
    },
    {
      name: 'an APICallError with no status',
      error: apiCallError(undefined, `No host for ${KEYS.openai}`),
      message: 'The model call got no answer: No host for [redacted]',
    },
    {
      name: 'a host that makes the error itself',
      error: new ModelCallError(
        { kind: 'not-configured' },
        `Bad key ${KEYS.openai}`,
      ),
      message: 'Bad key [redacted]',
    },
  ],
  ({ name, error, message }) =>
    test(`no ModelCallError holds a key, whatever its kind: ${name}`, () => {
      const failed = modelCallError(error);

      assert.equal(failed?.message, message);
      for (const text of reachable(failed))
        assert.equal(text.includes(KEYS.openai), false, text);
    }),
);

void test.each(
  [
    'Incorrect API key provided: sk-3e25d***********************f470. You can find your API key at https://platform.openai.com/account/api-keys.',
    'API key not valid. Please pass a valid API key.',
    'invalid x-api-key',
    'Bearer authentication is required',
    'The risk-assessment-model-of-2024 does not exist',
    'No access to claude-3-5-sonnet-20241022 or meta-llama/llama-3.1-405b-instruct',
    'Deployment 550e8400-e29b-41d4-a716-446655440000 not found',
    'Overloaded (request req_011CSHoEeqs5C35K2UUqR7Fy)',
    'Please include the request ID req_039a6541c52c4da7b6e1079037fa4f9a in your message.',
    'Please include the request ID e55a091966de0141f8b2353962bb09eb in your message.',
    'Server error, request id: e55a091966de0141f8b2353962bb09eb',
  ],
  (words) =>
    test(`words that hold no key stay as the provider wrote them: ${words}`, () => {
      assert.equal(
        modelCallError(apiCallError(401, words))?.message,
        `The model call failed with HTTP 401: ${words}`,
      );
    }),
);

/** The error that @openrouter/ai-sdk-provider makes when `metadata.raw` is the text of an upstream. */
const openRouterError = (raw: string) =>
  new APICallError({
    ...SECRETS,
    message: `[Upstream] ${raw}`,
    statusCode: 502,
    data: {
      error: {
        message: 'Provider returned error',
        code: 502,
        metadata: { provider_name: 'Upstream', raw },
      },
    },
  });

void test.each(
  [
    {
      name: 'the raw text of an upstream, a page',
      error: openRouterError('<html>PROMPT-SECRET</html>'),
      message:
        'The model call failed with HTTP 502: [Upstream] Provider returned error',
    },
    ...[
      { name: 'JSON', raw: '{"detail":["PROMPT-SECRET"]}' },
      { name: 'a JSON list', raw: '["PROMPT-SECRET"]' },
      { name: 'two lines', raw: 'cannot answer\nPROMPT-SECRET' },
      { name: 'text with a tag', raw: 'cannot answer <b>PROMPT-SECRET</b>' },
      {
        name: 'a line of 201 characters',
        raw: 'PROMPT-SECRET'.padEnd(201, '.'),
      },
    ].map(({ name, raw }) => ({
      name: `the raw text of an upstream, ${name}`,
      error: openRouterError(raw),
      message:
        'The model call failed with HTTP 502: [Upstream] Provider returned error',
    })),
    {
      name: 'the response body itself',
      error: apiCallError(502, `Failed: ${SECRETS.responseBody}`),
      message: 'The model call failed with HTTP 502',
    },
    {
      name: 'a page that no field of the error holds',
      error: apiCallError(502, 'Bad: <!DOCTYPE html><p>PROMPT-SECRET</p>'),
      message: 'The model call failed with HTTP 502',
    },
  ],
  ({ name, error, message }) =>
    test(`a response body is never the message: ${name}`, () => {
      const failed = modelCallError(error);

      assert.equal(failed?.message, message);
      for (const text of reachable(failed)) assert.doesNotMatch(text, /SECRET/);
    }),
);

void test.each(
  [
    {
      name: 'a sentence',
      raw: 'm is temporarily rate-limited upstream',
      words: 'm is temporarily rate-limited upstream',
    },
    {
      name: 'a line of 200 characters with its line end',
      raw: `${'.'.repeat(200)}\n`,
      words: '.'.repeat(200),
    },
    {
      name: 'a sentence with a key',
      raw: `Bad key ${KEYS.openai}`,
      words: 'Bad key [redacted]',
    },
  ],
  ({ name, raw, words }) =>
    test(`a refusal keeps the short plain text of an OpenRouter upstream: ${name}`, () => {
      assert.equal(
        modelCallError(openRouterError(raw))?.message,
        `The model call failed with HTTP 502: [Upstream] ${words}`,
      );
    }),
);

/**
 * The error that @openrouter/ai-sdk-provider makes for an answer of status 200
 * whose body has an `error`: `data` is that object, and not the whole body.
 */
const openRouterErrorIn200 = (code: number, message: string) =>
  new APICallError({
    url: SECRETS.url,
    requestBodyValues: SECRETS.requestBodyValues,
    responseHeaders: SECRETS.responseHeaders,
    message,
    statusCode: 200,
    data: { code, message, type: null, param: null },
  });

void test('an error that the provider sends with a status of 200 is a refusal with no status, and the key in its words is masked', () => {
  // Arrange
  const key = `sk-or-v1-${'0123456789abcdef'.repeat(4)}`;
  const error = openRouterErrorIn200(401, `Incorrect API key provided: ${key}`);

  // Act
  const failed = modelCallError(error);

  // Assert
  assert.deepEqual(failed?.failure, { kind: 'refused', statusCode: undefined });
  assert.equal(
    failed.message,
    'The provider refused the model call: Incorrect API key provided: [redacted]',
  );
  for (const text of [
    ...reachable(failed),
    inspect(failed, { depth: Infinity, showHidden: true }),
  ]) {
    assert.equal(text.includes(key), false, text);
    assert.doesNotMatch(text, /SECRET/);
  }
});

void test('an error that the provider sends with a status of 200 and that quotes a long prompt is cut to 400 characters', () => {
  // Arrange
  const error = openRouterErrorIn200(400, 'the quoted prompt '.repeat(50));

  // Act
  const failed = modelCallError(error);

  // Assert
  assert.deepEqual(failed?.failure, { kind: 'refused', statusCode: undefined });
  assert.equal(failed.message.length, 400);
  assert.match(
    failed.message,
    /^The provider refused the model call: the quoted prompt .*…$/,
  );
});

/**
 * What `embed` rejects with when OpenRouter answers 200 with this body. Its
 * embedding model does not look for an `error` there, so the body fails the
 * schema of an answer. The provider throws the error classes that it bundles,
 * which are not those of `@ai-sdk/provider`.
 */
const unreadEmbedding = (body: unknown) =>
  rejection(() =>
    embed({
      model: createOpenRouter({
        apiKey: 'KEY-SECRET',
        fetch: async () =>
          Response.json(body, { headers: { 'x-request': 'HEADER-SECRET' } }),
      }).textEmbeddingModel('m'),
      value: 'PROMPT-SECRET',
    }),
  );

void test.each(
  [
    {
      name: 'an object whose message quotes a key',
      error: { code: 401, message: `Bad key ${KEYS.openai}` },
      message: 'The provider refused the model call: Bad key [redacted]',
    },
    {
      name: 'a string that quotes a key',
      error: `Bad key ${KEYS.openai}`,
      message: 'The provider refused the model call: Bad key [redacted]',
    },
    {
      name: 'an object with no message and a key in another field',
      error: { code: 401, detail: KEYS.openai },
      message: 'The provider refused the model call',
    },
    {
      name: 'an object whose message has 900 characters',
      error: { message: 'the quoted prompt '.repeat(50) },
      message: `The provider refused the model call: ${'the quoted prompt '.repeat(50).slice(0, 362)}…`,
    },
    {
      name: 'an object whose message is a page',
      error: { message: `<html><body>${KEYS.openai}</body></html>` },
      message: 'The provider refused the model call',
    },
    {
      name: 'true',
      error: true,
      message: 'The provider refused the model call',
    },
    {
      name: 'a number',
      error: 401,
      message: 'The provider refused the model call',
    },
  ],
  ({ name, error, message }) =>
    test(`an error in the body of a 200 that the provider package did not look for is a refusal with no status, and nothing else of the body is in it: ${name}`, async () => {
      // Arrange
      const thrown = await unreadEmbedding({ error, note: 'BODY-SECRET' });

      // Act
      const failed = modelCallError(thrown);

      // Assert
      assert.ok(APICallError.isInstance(thrown));
      assert.equal(thrown.data, undefined);
      assert.deepEqual(failed?.failure, {
        kind: 'refused',
        statusCode: undefined,
      });
      assert.deepEqual(report(failed), { kind: 'operational', message });
      for (const text of [
        ...reachable(failed),
        inspect(failed, { depth: Infinity, showHidden: true }),
      ]) {
        assert.equal(text.includes(KEYS.openai), false, text);
        assert.doesNotMatch(text, /SECRET/);
      }
    }),
);

void test.each(
  [
    { name: 'whose error is null', body: { error: null, data: 'no list' } },
    { name: 'whose error is false', body: { error: false, data: 'no list' } },
    {
      name: 'whose error is an empty string',
      body: { error: '', data: 'no list' },
    },
    {
      name: 'whose error is an empty object',
      body: { error: {}, data: 'no list' },
    },
    {
      name: 'whose error is an empty list',
      body: { error: [], data: 'no list' },
    },
    { name: 'with no error', body: { note: 'an answer of another shape' } },
  ],
  ({ name, body }) =>
    test(`an answer of status 200 of another shape ${name} is no failed model call`, async () => {
      // Arrange
      const thrown = await unreadEmbedding(body);

      // Act
      const failed = modelCallError(thrown);

      // Assert
      assert.ok(APICallError.isInstance(thrown));
      assert.ok(TypeValidationError.isInstance(thrown.cause));
      assert.equal(failed, undefined);
    }),
);

void test.each(
  [
    {
      name: 'that is no JSON',
      message: 'Invalid JSON response',
      successfulResponseHandler: createJsonResponseHandler(
        jsonSchema({ type: 'object' }),
      ),
    },
    {
      name: 'whose reader throws',
      message: 'Failed to process successful response',
      successfulResponseHandler: async () => {
        throw new Error('bug');
      },
    },
  ],
  ({ name, message, successfulResponseHandler }) =>
    test(`an answer of status 200 ${name} is no failed model call`, async () => {
      // Arrange
      const error = await rejection(() =>
        postJsonToApi({
          url: 'https://p.test',
          body: { prompt: 'hi' },
          successfulResponseHandler,
          failedResponseHandler: createStatusCodeErrorResponseHandler(),
          fetch: async () => new Response('no JSON', { status: 200 }),
        }),
      );

      // Act
      const failed = modelCallError(error);

      // Assert
      assert.ok(APICallError.isInstance(error));
      assert.equal(error.message, message);
      assert.equal(error.statusCode, 200);
      assert.equal(failed, undefined);
    }),
);

void test('the message is one line of at most 400 characters', () => {
  // Act
  const short = modelCallError(
    apiCallError(429, 'Quota spent.\n\n  Limit: 0\n'),
  );
  const long = modelCallError(apiCallError(429, 'word\n'.repeat(1000)));

  // Assert
  assert.equal(
    short?.message,
    'The model call failed with HTTP 429: Quota spent. Limit: 0',
  );
  assert.equal(long?.message.length, 400);
  assert.match(
    long.message,
    /^The model call failed with HTTP 429: word [^\n]*…$/,
  );
});

void test.each(
  [
    {
      name: 'a colour',
      words: 'The quota is \u001B[31mspent\u001B[0m today',
      message: ': The quota is spent today',
    },
    {
      name: 'a cursor move and an erased line',
      words: 'The quota\u001B[1A\u001B[2K is spent',
      message: ': The quota is spent',
    },
    {
      name: 'a hyperlink, whose address goes and whose text stays',
      words:
        'See \u001B]8;;https://p.test\u0007the docs\u001B]8;;\u0007 or \u001B]8;;https://p.test\u001B\\the page\u001B]8;;\u001B\\',
      message: ': See the docs or the page',
    },
    {
      name: 'a write to the clipboard',
      words: 'The quota\u001B]52;c;aGk=\u0007 is spent',
      message: ': The quota is spent',
    },
    {
      name: 'a colour with the 8-bit introducer',
      words: 'The quota is \u009B31mspent',
      message: ': The quota is spent',
    },
    {
      name: 'an escape character with no sequence',
      words: 'The quota\u001B is spent',
      message: ': The quota is spent',
    },
    {
      name: 'a device control string, whose text stays',
      words: 'The quota \u001BPq#0\u001B\\ is spent',
      message: ': The quota q#0\\ is spent',
    },
    {
      name: 'an 8-bit operating system command, whose text stays',
      words: 'The quota \u009D0;title\u009C is spent',
      message: ': The quota 0;title is spent',
    },
    {
      name: 'a null, a bell, a backspace and a delete',
      words: 'The\u0000 quota\u0007 is\u0008 spent\u007F',
      message: ': The quota is spent',
    },
    {
      name: 'a carriage return, which becomes a space',
      words: 'The quota\ris spent',
      message: ': The quota is spent',
    },
    {
      name: 'a control character between two spaces, which become one',
      words: 'The quota \u0007 is spent',
      message: ': The quota is spent',
    },
    {
      name: 'a direction override and a direction isolate',
      words: 'The \u202Equota\u202C is \u2066spent\u2069',
      message: ': The quota is spent',
    },
    {
      name: 'no code, but the direction marks and the joiner that real text needs',
      words: 'The \u200Equota\u200F of 👩\u200D💻 is spent',
      message: ': The \u200Equota\u200F of 👩\u200D💻 is spent',
    },
    {
      name: 'a code and no word',
      words: '\u001B[0m',
      message: '',
    },
    {
      name: '362 characters, each in a colour, which with the status are 399',
      words: '\u001B[31mw\u001B[0m'.repeat(362),
      message: `: ${'w'.repeat(362)}`,
    },
    {
      name: 'a word after 10,000 characters of codes, which is not read',
      words: `${'\u001B[0m'.repeat(2500)}late`,
      message: '',
    },
    {
      name: 'a key that a colour splits',
      words: `Bad key sk-ant-\u001B[0mapi03-${'F'.repeat(24)}`,
      message: ': Bad key [redacted]',
    },
    {
      name: 'a key that a bell splits',
      words: `Bad key sk-ant-\u0007api03-${'F'.repeat(24)}`,
      message: ': Bad key [redacted]',
    },
  ],
  ({ name, words, message }) =>
    test(`the message of a refusal holds no terminal code, and the words of the provider stay: ${name}`, () => {
      assert.equal(
        modelCallError(apiCallError(429, words))?.message,
        `The model call failed with HTTP 429${message}`,
      );
    }),
);

const refusing = async () => {
  throw apiCallError(401, 'invalid x-api-key');
};
const languageModel = () =>
  new MockLanguageModelV4({ doGenerate: refusing, doStream: refusing });

void test.each(
  [
    {
      name: 'generateText',
      call: () => generateText({ model: languageModel(), prompt: 'hi' }),
    },
    {
      name: 'generateText with an object as its output',
      call: () =>
        generateText({
          model: languageModel(),
          output: Output.object({ schema: jsonSchema({ type: 'object' }) }),
          prompt: 'hi',
        }),
    },
    {
      name: 'embed',
      call: () =>
        embed({
          model: new MockEmbeddingModelV4({ doEmbed: refusing }),
          value: 'hi',
        }),
    },
    {
      name: 'embedMany',
      call: () =>
        embedMany({
          model: new MockEmbeddingModelV4({ doEmbed: refusing }),
          values: ['hi', 'ho'],
        }),
    },
  ],
  ({ name, call }) =>
    test(`${name} rejects with the error that modelCallError reads`, async () => {
      const error = await rejection(call);

      assert.deepEqual(modelCallError(error)?.failure, {
        kind: 'refused',
        statusCode: 401,
      });
    }),
);

/** The documented way to read `streamText`: one `catch` around the loop. */
async function readText(
  result: ReturnType<typeof streamText>,
  onText: (text: string) => void,
): Promise<void> {
  try {
    for await (const part of result.stream) {
      if (part.type === 'error') throw part.error;
      if (part.type === 'text-delta') onText(part.text);
    }
  } catch (error) {
    throw modelCallError(error) ?? error;
  }
}

void test('streamText gives a refusal in the error part and in onError, textStream ends without it, and the promise of the text does not hold it', async () => {
  // Arrange
  const seen: unknown[] = [];
  const call = () =>
    streamText({
      model: languageModel(),
      prompt: 'hi',
      onError: ({ error }) => {
        seen.push(error);
      },
    });

  // Act
  const thrown = await rejection(() => readText(call(), () => undefined));
  const texts = await Array.fromAsync(call().textStream);
  const text = await rejection(() => call().text);

  // Assert
  assert.ok(thrown instanceof ModelCallError);
  assert.deepEqual(thrown.failure, { kind: 'refused', statusCode: 401 });
  assert.equal(seen.length, 3);
  for (const error of seen)
    assert.deepEqual(modelCallError(error)?.failure, thrown.failure);
  assert.equal(texts.join(''), '');
  assert.equal(modelCallError(text), undefined);
});

void test('a connection that breaks in the middle of a stream throws from the loop and not in onError, and one catch around the loop gives no-answer', async () => {
  // Arrange
  const seen: unknown[] = [];
  const texts: string[] = [];
  const call = () => {
    const chunks: LanguageModelV4StreamPart[] = [
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: '1' },
      { type: 'text-delta', id: '1', delta: 'Hello' },
    ];
    return streamText({
      model: new MockLanguageModelV4({
        doStream: async () => ({
          // An error drops the chunks that wait, so it comes when they are read.
          stream: new ReadableStream({
            pull(controller) {
              const chunk = chunks.shift();
              if (chunk !== undefined) controller.enqueue(chunk);
              else
                controller.error(
                  new APICallError({
                    ...SECRETS,
                    message: 'Failed to process successful response',
                    statusCode: 200,
                    isRetryable: true,
                  }),
                );
            },
          }),
        }),
      }),
      prompt: 'PROMPT-SECRET',
      onError: ({ error }) => {
        seen.push(error);
      },
    });
  };

  // Act
  const thrown = await rejection(() =>
    readText(call(), (text) => {
      texts.push(text);
    }),
  );
  const ofTextStream = await rejection(() =>
    Array.fromAsync(call().textStream),
  );
  const ofText = await rejection(() => call().text);

  // Assert
  assert.deepEqual(texts, ['Hello']);
  assert.deepEqual(report(thrown), {
    kind: 'operational',
    message:
      'The model call got no answer: Failed to process successful response',
  });
  assert.doesNotMatch(
    inspect(thrown, { depth: Infinity, showHidden: true }),
    /SECRET/,
  );
  for (const raw of [ofTextStream, ofText]) {
    assert.ok(APICallError.isInstance(raw));
    assert.deepEqual(modelCallError(raw)?.failure, { kind: 'no-answer' });
  }
  assert.deepEqual(seen, []);
});

void test('a refusal inside a stream that has no HTTP status is refused with the status undefined', async () => {
  // Arrange
  const { stream } = streamText({
    model: new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: 'stream-start', warnings: [] },
            {
              type: 'error',
              error: {
                message: 'context length exceeded',
                type: 'invalid_request_error',
              },
            },
          ],
        }),
      }),
    }),
    prompt: 'hi',
    onError: () => undefined,
  });

  // Act
  const errors: unknown[] = [];
  for await (const part of stream)
    if (part.type === 'error') errors.push(part.error);
  const failed = modelCallError(errors[0]);

  // Assert
  assert.ok(StreamProviderError.isInstance(errors[0]));
  assert.deepEqual(failed?.failure, {
    kind: 'refused',
    statusCode: undefined,
  });
  assert.equal(
    failed.message,
    'The provider refused the model call: context length exceeded',
  );
});

void test('an answer of status 200 with no body is no answer', () => {
  // Arrange
  const error = new APICallError({
    ...SECRETS,
    message: 'Failed to process successful response',
    statusCode: 200,
    cause: new EmptyResponseBodyError({}),
  });

  // Act
  const failed = modelCallError(error);

  // Assert
  assert.deepEqual(failed?.failure, { kind: 'no-answer' });
});

void test('generateText over an answer of status 200 with an empty body gets no answer', async () => {
  // Arrange
  const model = new MockLanguageModelV4({
    // The helpers with which each provider of the AI SDK reads an answer.
    doGenerate: async () => {
      const { value } = await postJsonToApi({
        url: 'https://p.test',
        body: { prompt: 'hi' },
        successfulResponseHandler: createJsonResponseHandler(
          jsonSchema<LanguageModelV4GenerateResult>({ type: 'object' }),
        ),
        failedResponseHandler: createStatusCodeErrorResponseHandler(),
        fetch: async () => new Response('', { status: 200 }),
      });
      return value;
    },
  });

  // Act
  const error = await rejection(() => generateText({ model, prompt: 'hi' }));

  // Assert
  assert.deepEqual(modelCallError(error)?.failure, { kind: 'no-answer' });
});

void test('a call that timeoutMiddleware ends got no answer', async (t) => {
  // Arrange
  await using clock = new TestClock(t, 0);
  const started = new Latch();
  const model = wrapLanguageModel({
    model: new MockLanguageModelV4({
      modelId: 'm',
      doGenerate: () => {
        started.open();
        return new Promise(() => undefined);
      },
    }),
    middleware: timeoutMiddleware({ milliseconds: 1_000, clock }),
  });

  // Act
  const rejected = rejection(() =>
    generateText({ model, prompt: 'hi', maxRetries: 0 }),
  );
  await started.wait();
  await clock.tick(1_000);
  const failed = modelCallError(await rejected);

  // Assert
  assert.deepEqual(failed?.failure, { kind: 'no-answer' });
  assert.equal(
    failed.message,
    'The model call got no answer: The language model m gave no answer within 1000 ms.',
  );
});

void test('a bug in the function that gives the gateway its key is no failed model call', async () => {
  // Arrange
  const gateway = createGateway({
    apiKey: async () => {
      throw new TypeError('bug');
    },
  });

  // Act
  const error = await rejection(() =>
    embed({ model: gateway.embeddingModel('openai/embed'), value: 'hi' }),
  );

  // Assert
  assert.ok(GatewayAuthenticationError.isInstance(error));
  assert.equal(modelCallError(error), undefined);
});

void test('a gateway that gets no OIDC token of Vercel is not configured', () => {
  // Arrange
  const cause = Object.assign(new Error('The token is missing'), {
    name: 'VercelOidcTokenError',
  });

  // Act
  const failed = modelCallError(new GatewayAuthenticationError({ cause }));

  // Assert
  assert.deepEqual(failed?.failure, { kind: 'not-configured' });
});

/** The error of the AI SDK's own POST whose `fetch` fails with this cause. */
const failedFetch = (cause: unknown) =>
  rejection(() =>
    postJsonToApi({
      url: 'https://host.test/v1?key=URL-SECRET',
      body: { prompt: 'PROMPT-SECRET' },
      successfulResponseHandler: createJsonResponseHandler(
        jsonSchema({ type: 'object' }),
      ),
      failedResponseHandler: createStatusCodeErrorResponseHandler(),
      fetch: async () => {
        throw new TypeError('fetch failed', { cause });
      },
    }),
  );

/** What the `fetch` of Bun 1.5.0 throws, with no cause, when it reaches no host. */
const unreached = [
  { code: 'ECONNREFUSED', syscall: 'connect' },
  { code: 'EAI_AGAIN', syscall: 'getaddrinfo' },
  { code: 'ENOTFOUND', syscall: 'getaddrinfo' },
  { code: 'ENETUNREACH', syscall: 'connect' },
  { code: 'EHOSTUNREACH', syscall: 'connect' },
].map(({ code, syscall }) => ({
  code,
  thrown: () =>
    Object.assign(new TypeError(`${syscall} ${code} host.test`), {
      code,
      syscall,
    }),
  words: `${syscall} ${code} host.test`,
}));

void test.each(
  unreached.flatMap(({ code, thrown, words }) => {
    const fetch = async () => {
      throw thrown();
    };
    return [
      {
        name: `OpenRouter, whose fetch throws ${code}`,
        model: createOpenRouter({
          apiKey: 'KEY-SECRET',
          fetch,
        }).textEmbeddingModel('m'),
        words,
      },
      {
        name: `a gateway, whose fetch throws ${code}`,
        model: gatewayOver(fetch).embeddingModel('openai/embed'),
        words,
      },
    ];
  }),
  ({ name, model, words }) =>
    test(`an embedding call of ${name} with no cause, got no answer`, async () => {
      // Act
      const error = await rejection(() =>
        embed({ model, value: 'PROMPT-SECRET', maxRetries: 0 }),
      );
      const failed = modelCallError(error);

      // Assert
      assert.deepEqual(failed?.failure, { kind: 'no-answer' });
      assert.ok(failed.message.endsWith(words), failed.message);
      assert.doesNotMatch(inspect(failed, { depth: Infinity }), /SECRET/);
    }),
);

void test.each(
  unreached.filter(({ code }) => code !== 'ECONNREFUSED'),
  ({ code, thrown, words }) =>
    test(`the bare TypeError of a fetch with the code ${code} is no answer, alone and as the last error of a RetryError`, () => {
      // Arrange
      const error = thrown();

      // Act
      const failed = modelCallError(error);
      const retried = modelCallError(
        new RetryError({
          message: 'Failed after 2 attempts with non-retryable error',
          reason: 'errorNotRetryable',
          errors: [apiCallError(408), error],
        }),
      );

      // Assert
      for (const each of [failed, retried]) {
        assert.deepEqual(each?.failure, { kind: 'no-answer' });
        assert.equal(each.message, `The model call got no answer: ${words}`);
      }
    }),
);

void test.each(unreached, ({ code, thrown, words }) =>
  test(`a failed fetch whose cause has the code ${code}, as Node gives it, got no answer`, async () => {
    // Arrange
    const error = await failedFetch(thrown());

    // Act
    const failed = modelCallError(error);

    // Assert
    assert.deepEqual(failed?.failure, { kind: 'no-answer' });
    assert.equal(
      failed.message,
      `The model call got no answer: Cannot connect to API: ${words}`,
    );
  }),
);

void test('a failed lookup that no fetch threw, as of the database of a cache, is no failed model call', async () => {
  // Arrange
  const lost = Object.assign(new Error('getaddrinfo ENOTFOUND db.test'), {
    code: 'ENOTFOUND',
    syscall: 'getaddrinfo',
  });
  const model = new MockEmbeddingModelV4({
    doEmbed: async () => {
      throw lost;
    },
  });

  // Act
  const error = await rejection(() => embed({ model, value: 'hi' }));

  // Assert
  assert.equal(error, lost);
  assert.equal(modelCallError(error), undefined);
});

/**
 * What Node's own connect gives for a host with these addresses, where nothing
 * listens on port 1. It is the cause of a failed `fetch`.
 */
async function refusedConnection(...addresses: string[]): Promise<unknown> {
  const lookup: LookupFunction = (_host, _options, callback) => {
    callback(
      null,
      addresses.map((address) => ({ address, family: isIP(address) })),
    );
  };
  const socket = connect({
    host: 'host.test',
    port: 1,
    lookup,
    autoSelectFamily: true,
  });
  const emitted: unknown[] = await once(socket, 'error');
  return emitted[0];
}

void test('a host with two addresses where nothing listens got no answer, and the message names the code and both addresses', async () => {
  // Arrange
  const error = await failedFetch(await refusedConnection('127.0.0.1', '::1'));

  // Act
  const failed = modelCallError(error);

  // Assert
  assert.ok(APICallError.isInstance(error));
  assert.equal(error.message, 'Cannot connect to API: ');
  assert.deepEqual(failed?.failure, { kind: 'no-answer' });
  // A machine with no IPv6 gives the second address another code.
  assert.match(
    failed.message,
    /^The model call got no answer: Cannot connect to API: connect ECONNREFUSED 127\.0\.0\.1:1, connect E[A-Z]+ ::1:1\b/,
  );
  assert.doesNotMatch(failed.message, /SECRET/);
});

void test('a host with one address where nothing listens keeps the message of the AI SDK', async () => {
  // Arrange
  const error = await failedFetch(await refusedConnection('127.0.0.1'));

  // Act
  const failed = modelCallError(error);

  // Assert
  assert.deepEqual(failed?.failure, { kind: 'no-answer' });
  assert.equal(
    failed.message,
    'The model call got no answer: Cannot connect to API: connect ECONNREFUSED 127.0.0.1:1',
  );
});

void test.each(
  [
    {
      name: 'has a code and no message gives the code',
      cause: Object.assign(new Error(''), { code: 'ECONNREFUSED' }),
      reason: 'ECONNREFUSED',
    },
    {
      name: 'has no code and no message says that no reason was given',
      cause: new Error(''),
      reason: 'no reason given',
    },
    {
      name: 'holds a key in the words of one address masks the key',
      cause: new AggregateError([
        new Error('connect ECONNREFUSED https://host.test/v1?key=abcdef12'),
      ]),
      reason: 'connect ECONNREFUSED https://host.test/v1?key=[redacted]',
    },
  ],
  ({ name, cause, reason }) =>
    test(`the message of a failed fetch whose cause ${name}`, async () => {
      // Arrange
      const error = await failedFetch(cause);

      // Act
      const failed = modelCallError(error);

      // Assert
      assert.deepEqual(failed?.failure, { kind: 'no-answer' });
      assert.equal(
        failed.message,
        `The model call got no answer: Cannot connect to API: ${reason}`,
      );
    }),
);
