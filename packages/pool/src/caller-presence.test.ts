import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';

import { FileLock, Presence, TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { open } from '@zukhruf/sqlite-open';

import { CallerPresenceFile } from './caller-presence.ts';

// A Pool takes its presence at a new pipe address, so no test can hold the
// file before the take; the class takes a known address.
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
  test(`a take while ${name} holds the presence file for a moment takes it once the holder lets go`, async () => {
    await using folder = await new TemporaryFiles().directory('pool-');
    const store = `${folder.path}/pool.sqlite`;
    const path = `${store}.callers/a.presence`;
    await mkdir(`${store}.callers`);
    await writeFile(path, '');
    using holder = new DisposableStack();
    holder.use(hold(path));
    const released = setTimeout(() => holder.dispose(), 100);
    try {
      const presence = await new CallerPresenceFile(store, '/pipes/a').take(
        globalThis,
      );

      assert.equal(new CallerPresenceFile(store, '/pipes/a').lives(), true);
      await presence.end();
    } finally {
      clearTimeout(released);
    }
  }),
);

test('a take while an owner holds the presence file fails, naming the file as locked already', async () => {
  await using folder = await new TemporaryFiles().directory('pool-');
  const store = `${folder.path}/pool.sqlite`;
  const path = `${store}.callers/a.presence`;
  await mkdir(`${store}.callers`);
  using owner = Presence.tryOpen(path);
  assert.ok(owner);

  await assert.rejects(
    new CallerPresenceFile(store, '/pipes/a').take(globalThis),
    {
      message: `The presence file ${JSON.stringify(path)} is locked already, but it belongs to one caller only. Another program opened it.`,
    },
  );

  assert.equal(Presence.check(path), 'present');
});
