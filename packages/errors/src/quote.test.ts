import assert from 'node:assert/strict';
import { test } from 'node:test';

import { quote } from './index.ts';

void test('a text of 128 characters is quoted whole, with no mark', () => {
  const text = 'k'.repeat(128);

  assert.equal(quote(text), `"${text}"`);
});

void test('a text of 129 characters keeps its first 128, and the mark is after the closing quote', () => {
  const text = `${'k'.repeat(128)}z`;

  assert.equal(quote(text), `"${'k'.repeat(128)}"...`);
});

void test('an empty text is two quotes', () => {
  assert.equal(quote(''), '""');
});

void test('a quote character and a backslash are escaped', () => {
  assert.equal(quote('a"b\\c'), '"a\\"b\\\\c"');
});

void test('a surrogate pair that the limit splits leaves its first half as an escape, and the result is well formed', () => {
  const text = `${'k'.repeat(127)}\u{1F600}`;

  const quoted = quote(text);

  assert.equal(quoted, `"${'k'.repeat(127)}\\ud83d"...`);
  assert.ok(quoted.isWellFormed());
});

void test('500 control characters give 128 whole escapes: 773 characters, the longest result', () => {
  const quoted = quote('\u0001'.repeat(500));

  assert.equal(quoted, `"${'\\u0001'.repeat(128)}"...`);
  assert.equal(quoted.length, 773);
});

void test('a flat text of 256 MiB (the test takes 512 MiB of memory) is cut, and the process goes on', () => {
  // 'a'.repeat(n) is not flat, and does not meet the V8 abort (#10889).
  const text = Buffer.alloc(256 * 1024 * 1024, 97).toString('latin1');

  assert.equal(quote(text), `"${'a'.repeat(128)}"...`);
});
