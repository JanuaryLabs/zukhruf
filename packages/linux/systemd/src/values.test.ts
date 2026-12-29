import assert from 'node:assert/strict';
import { test } from 'node:test';

import { specified } from './values.ts';

void test('the words of the template keep their specifiers, and each value is literal', () => {
  assert.equal(specified`%h/${'100%h'}/%%`.text, '%h/100%%h/%%');
});

void test('a "%" at the end of a word is a RangeError, because it would make a specifier with the value after it', () => {
  assert.throws(() => specified`100%`, RangeError);
  assert.throws(() => specified`%${'h'}`, RangeError);
  assert.throws(() => specified`%%%${'h'}`, RangeError);
});
