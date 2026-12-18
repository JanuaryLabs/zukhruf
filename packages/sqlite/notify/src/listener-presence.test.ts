import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';

import { FileLock, Presence, TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { open } from '@zukhruf/sqlite-open';

import { ListenerPresenceFile } from './listener-presence.ts';

// The presence path takes a random id in `listen`, so no test can hold its
// lock before the listen takes it; the class takes a known id.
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
    await using folder = await new TemporaryFiles().directory('notify-');
    const database = `${folder.path}/app.sqlite`;
    const path = `${database}.listeners/a.presence`;
    await mkdir(`${database}.listeners`);
    await writeFile(path, '');
    using holder = new DisposableStack();
    holder.use(hold(path));
    const released = setTimeout(() => holder.dispose(), 100);
    try {
      const presence = await new ListenerPresenceFile(database, 'a').take(
        globalThis,
      );

      assert.equal(new ListenerPresenceFile(database, 'a').lives(), true);
      await presence.end();
    } finally {
      clearTimeout(released);
    }
  }),
);

test('a take while an owner holds the presence file fails, naming the file as locked already', async () => {
  await using folder = await new TemporaryFiles().directory('notify-');
  const database = `${folder.path}/app.sqlite`;
  const path = `${database}.listeners/a.presence`;
  await mkdir(`${database}.listeners`);
  using owner = Presence.tryOpen(path);
  assert.ok(owner);

  await assert.rejects(
    new ListenerPresenceFile(database, 'a').take(globalThis),
    {
      message: `The presence file ${JSON.stringify(path)} is locked already, but it belongs to one listener only. Another program opened it.`,
    },
  );

  assert.equal(Presence.check(path), 'present');
});

test('a take while a check holds the presence file for more than 1 s fails with the error of Presence.open, which says the file is free but checked without a pause', async () => {
  await using folder = await new TemporaryFiles().directory('notify-');
  const database = `${folder.path}/app.sqlite`;
  const path = `${database}.listeners/a.presence`;
  await mkdir(`${database}.listeners`);
  await writeFile(path, '');
  using reader = open(path, { readOnly: true, timeout: 0 });
  reader.exec('BEGIN');
  reader.prepare('SELECT count(*) FROM sqlite_schema').get();

  await assert.rejects(
    new ListenerPresenceFile(database, 'a').take(globalThis),
    {
      message: `The presence ${JSON.stringify(path)} is free, but other processes checked it without a pause for 1 second, so it cannot be opened.`,
    },
  );
});
