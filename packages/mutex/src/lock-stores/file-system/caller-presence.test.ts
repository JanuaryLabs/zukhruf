import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';

import { FileLock, Presence, TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { open } from '@zukhruf/sqlite-open';

import { CallerPresence } from './caller-presence.ts';
import { Caller } from './caller.ts';

// A lock store claims the presence of a new caller id, so no test can hold the
// file before the claim; the class takes a known caller.
const momentaryHolders = [
  {
    name: 'a check of the presence (a read that holds a shared lock)',
    hold: (path: string): Disposable => {
      const reader = open(path, { readOnly: true, timeout: 0 });
      reader.exec('BEGIN');
      reader.prepare('SELECT count(*) FROM sqlite_schema').get();
      return { [Symbol.dispose]: () => reader.close() };
    },
  },
  {
    name: 'a deleter (a handle that holds the exclusive lock)',
    hold: (path: string): Disposable => {
      const lock = FileLock.open(path);
      assert.equal(lock.tryLock(), true);
      return lock;
    },
  },
];

void test.each(momentaryHolders, ({ name, hold }) =>
  test(`a claim while ${name} holds the presence file for a moment claims it once the holder lets go`, async () => {
    await using folder = await new TemporaryFiles().directory('mutex-');
    const record = `${folder.path}/key.lock`;
    const caller = new Caller(process.pid, 'host', 'a');
    const path = CallerPresence.pathOf(record, caller);
    await writeFile(path, '');
    using holder = new DisposableStack();
    holder.use(hold(path));
    const released = setTimeout(() => holder.dispose(), 100);
    try {
      const presence = await CallerPresence.claim(record, caller, globalThis);

      assert.equal(Presence.check(path), 'present');
      await presence.withdraw();
    } finally {
      clearTimeout(released);
    }
  }),
);

test('a claim while an owner holds the presence file fails, naming the file as locked already', async () => {
  await using folder = await new TemporaryFiles().directory('mutex-');
  const record = `${folder.path}/key.lock`;
  const caller = new Caller(process.pid, 'host', 'a');
  const path = CallerPresence.pathOf(record, caller);
  using owner = Presence.tryOpen(path);
  assert.ok(owner);

  await assert.rejects(
    async () => CallerPresence.claim(record, caller, globalThis),
    {
      message: `The presence file ${JSON.stringify(path)} is locked already, but it belongs to one caller only. Another program opened it.`,
    },
  );

  assert.equal(Presence.check(path), 'present');
});
