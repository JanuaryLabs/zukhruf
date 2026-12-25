import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Image, type RealtimeSignal, specified } from './values.ts';

void test('the mount options of an image without a partition that systemd mounts do not compile', () => {
  const images: Image[] = [
    { source: '/a', options: { root: 'ro', usr: 'nosuid' } },
    // @ts-expect-error systemd reports the name and drops the options.
    { source: '/a', options: { foo: 'ro' } },
    // @ts-expect-error systemd takes the name, and mounts no such partition.
    { source: '/a', options: { swap: 'ro' } },
    // @ts-expect-error A text could name any partition.
    { source: '/a', options: 'foo:ro' },
  ];
  assert.equal(images.length, 4);
});

void test('a word that is no realtime signal, or that systemd reads as another one, does not compile', () => {
  const signals: RealtimeSignal[] = [
    'RTMIN+0',
    'RTMAX-30',
    // @ts-expect-error The last realtime signal is RTMIN+30.
    'RTMIN+31',
    // @ts-expect-error systemd reads the octal 8.
    'RTMAX-010',
    // @ts-expect-error There is no half of a signal.
    'RTMIN+1.5',
  ];
  assert.equal(signals.length, 5);
});

void test('the words of the template keep their specifiers, and each value is literal', () => {
  assert.equal(specified`%h/${'100%h'}/%%`.text, '%h/100%%h/%%');
});

void test('a "%" at the end of a word is a RangeError, because it would make a specifier with the value after it', () => {
  assert.throws(() => specified`100%`, RangeError);
  assert.throws(() => specified`%${'h'}`, RangeError);
  assert.throws(() => specified`%%%${'h'}`, RangeError);
});

void test('a "%" that systemd reports or keeps stays in the text', () => {
  assert.equal(specified`%z`.text, '%z');
  assert.equal(specified`100% sure`.text, '100% sure');
});
