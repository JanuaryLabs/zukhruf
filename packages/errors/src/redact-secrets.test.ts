import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { redactSecrets } from './index.ts';

/** Made up, and of no known shape: only the label before it tells that it is a secret. */
const unbranded = '0f'.repeat(8);

void test.each(
  [
    {
      shape: 'a value after an API key label',
      text: `Consumer 'api_key:${unbranded}' is suspended`,
      redacted: "Consumer 'api_key:[redacted]' is suspended",
    },
    {
      shape: 'a key in the query of a URL',
      text: `No route for https://p.test/v1?key=${unbranded}&alt=sse`,
      redacted: 'No route for https://p.test/v1?key=[redacted]&alt=sse',
    },
    {
      shape: 'a Bearer token',
      text: `Authorization "Bearer ${unbranded}" is refused`,
      redacted: 'Authorization "Bearer [redacted]" is refused',
    },
    {
      shape: 'a key with the prefix of a provider',
      text: `Incorrect API key provided: sk-proj-${'F'.repeat(24)}.`,
      redacted: 'Incorrect API key provided: [redacted].',
    },
    {
      shape: 'a Google access token',
      text: `The token ya29.${'F'.repeat(20)} expired`,
      redacted: 'The token [redacted] expired',
    },
    {
      shape: 'an AWS access key id',
      text: `The key AKIA${'F'.repeat(16)} is not active`,
      redacted: 'The key [redacted] is not active',
    },
    {
      shape: 'a JWT',
      text: `The token eyJ${'F'.repeat(20)}.${'F'.repeat(20)}.${'F'.repeat(20)} expired`,
      redacted: 'The token [redacted] expired',
    },
    {
      shape: 'each of two keys on two lines',
      text: `gsk_${'F'.repeat(24)}\nhf_${'F'.repeat(24)}`,
      redacted: '[redacted]\n[redacted]',
    },
  ],
  ({ shape, text, redacted }) =>
    test(`${shape} becomes [redacted], and the text around it stays`, () => {
      assert.equal(redactSecrets(text), redacted);
    }),
);

const prefixKey = `sk-proj-${'F'.repeat(24)}`;

void test.each(
  [
    { code: 'a colour code after a raw ESC', before: '\x1b[31m' },
    { code: 'a colour code with two parameters', before: '\x1b[1;31m' },
    {
      code: 'a colour code after an ESC written as \\x1B',
      before: '\\x1B[31m',
    },
    {
      code: 'a colour code after an ESC written as \\u001b',
      before: '\\u001b[31m',
    },
    { code: 'an escaped \\b', before: '\\b' },
    { code: 'an escaped \\f', before: '\\f' },
    { code: 'an escaped \\n', before: '\\n' },
    { code: 'an escaped \\r', before: '\\r' },
    { code: 'an escaped \\t', before: '\\t' },
    { code: 'an escaped \\v', before: '\\v' },
    { code: 'an escaped \\x0A', before: '\\x0A' },
    { code: 'an escaped \\u000a', before: '\\u000a' },
    { code: 'the percent code %20', before: '%20' },
    { code: 'the percent code %0a', before: '%0a' },
  ],
  ({ code, before }) =>
    test(`a key right after ${code} becomes [redacted], and the code stays`, () => {
      assert.equal(
        redactSecrets(`refused: ${before}${prefixKey}`),
        `refused: ${before}[redacted]`,
      );
    }),
);

void test.each(
  [
    { shape: 'an API key label', label: 'api_key: ', secret: unbranded },
    { shape: 'a Bearer token', label: 'Bearer ', secret: unbranded },
    {
      shape: 'a Google access token',
      label: '',
      secret: `ya29.${'F'.repeat(20)}`,
    },
    {
      shape: 'an AWS access key id',
      label: '',
      secret: `AKIA${'F'.repeat(16)}`,
    },
    {
      shape: 'a JWT',
      label: '',
      secret: `eyJ${'F'.repeat(20)}.${'F'.repeat(20)}.${'F'.repeat(20)}`,
    },
  ],
  ({ shape, label, secret }) =>
    test(`the secret of ${shape} right after a colour code becomes [redacted]`, () => {
      assert.equal(
        redactSecrets(`refused: \x1b[31m${label}${secret}\x1b[39m`),
        `refused: \x1b[31m${label}[redacted]\x1b[39m`,
      );
    }),
);

void test.each(
  [
    { text: `task-${'a'.repeat(20)}` },
    { text: `risk-${'a'.repeat(20)}` },
    { text: `mask-${'a'.repeat(20)}` },
    { text: `C:\\new\\task-${'a'.repeat(20)}` },
  ],
  ({ text }) =>
    test(`${text} holds the prefix of a key inside a word, and stays`, () => {
      assert.equal(redactSecrets(text), text);
    }),
);

void test('a label counts in any case, and the prefix of a provider only in its own', () => {
  const notAKey = `SK-${'F'.repeat(24)}`;

  assert.equal(
    redactSecrets(`API_KEY=${unbranded} ${notAKey}`),
    `API_KEY=[redacted] ${notAKey}`,
  );
});
