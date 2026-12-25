// Claims that only the type checker sees (ADR 0009). They hold when typecheck passes: each line
// that expects an error must meet one, and every other line must compile.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type {
  AnswerChecks,
  CalledMethod,
  Client,
  NotifiedMethod,
} from './index.ts';
import { isVoid } from './testing/is-void.ts';

interface Peer {
  add(a: number, b: number): number;
  open(): Promise<void>;
  drain(): void | Promise<void>;
  find(): unknown;
  forget(): undefined;
  fail(): never;
  parse(text: string): ReturnType<typeof JSON.parse>;
  abort(reason: string): void;
}

/** A protocol with no called method. */
interface Listener {
  stop(): void;
}

void test('a method that returns void is notified, and a call of it does not compile', () => {
  const notified: NotifiedMethod<Peer>[] = ['abort'];

  const notify = (peer: Client<Peer>) => peer.notify('abort', ['late']);
  // @ts-expect-error TS2345: nothing answers a method that returns void
  const call = (peer: Client<Peer>) => peer.call('abort', ['late']);

  assert.deepEqual(notified, ['abort']);
  assert.notEqual(notify, call);
});

void test('a method that returns anything else is called, Promise<void> included', () => {
  const called: CalledMethod<Peer>[] = [
    'add',
    'open',
    'drain',
    'find',
    'forget',
    'fail',
  ];

  const calls = [
    (peer: Client<Peer>): Promise<number> => peer.call('add', [1, 2]),
    (peer: Client<Peer>): Promise<void> => peer.call('open', []),
    (peer: Client<Peer>): Promise<void> => peer.call('drain', []),
    (peer: Client<Peer>): Promise<unknown> => peer.call('find', []),
    (peer: Client<Peer>): Promise<undefined> => peer.call('forget', []),
    (peer: Client<Peer>): Promise<never> => peer.call('fail', []),
  ];

  assert.equal(calls.length, called.length);
});

void test('a notification of a method that is answered does not compile, because its value or its error would be lost', () => {
  const notifications = [
    // @ts-expect-error TS2345: its value would be lost
    (peer: Client<Peer>) => peer.notify('add', [1, 2]),
    // @ts-expect-error TS2345: its error would be lost
    (peer: Client<Peer>) => peer.notify('open', []),
    // @ts-expect-error TS2345: it may return a promise, whose error would be lost
    (peer: Client<Peer>) => peer.notify('drain', []),
    // @ts-expect-error TS2345: its value would be lost
    (peer: Client<Peer>) => peer.notify('find', []),
    // @ts-expect-error TS2345: undefined is an answer
    (peer: Client<Peer>) => peer.notify('forget', []),
    // @ts-expect-error TS2345: its error would be lost
    (peer: Client<Peer>) => peer.notify('fail', []),
  ];

  assert.equal(notifications.length, 6);
});

void test('a method that returns any is called, and a notification of it does not compile', () => {
  const called: CalledMethod<Peer>[] = ['parse'];

  const call = (peer: Client<Peer>): Promise<unknown> =>
    peer.call('parse', ['{}']);
  // @ts-expect-error TS2345: its value would be lost
  const notify = (peer: Client<Peer>) => peer.notify('parse', ['{}']);

  assert.deepEqual(called, ['parse']);
  assert.notEqual(call, notify);
});

void test('a called method needs its check, and a notified one takes none', () => {
  const open: AnswerChecks<Pick<Peer, 'open' | 'abort'>> = { open: isVoid };
  // @ts-expect-error TS2741: nothing would check the answer of open
  const unchecked: AnswerChecks<Pick<Peer, 'open' | 'abort'>> = {};
  const checked: AnswerChecks<Pick<Peer, 'open' | 'abort'>> = {
    open: isVoid,
    // @ts-expect-error TS2322: nothing answers abort, so its check would never run
    abort: isVoid,
  };

  assert.deepEqual([open, unchecked, checked].map(Object.keys), [
    ['open'],
    [],
    ['open', 'abort'],
  ]);
});

void test('a protocol with no called method takes no check, also not in a variable', () => {
  const stale = { stop: isVoid };

  const none: AnswerChecks<Listener> = {};
  // @ts-expect-error TS2322: nothing answers stop, so its check would never run
  const literal: AnswerChecks<Listener> = { stop: isVoid };
  // @ts-expect-error TS2322: nothing answers stop, so its check would never run
  const variable: AnswerChecks<Listener> = stale;

  assert.deepEqual([none, literal, variable].map(Object.keys), [
    [],
    ['stop'],
    ['stop'],
  ]);
});
