import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { test } from 'node:test';

import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { TemporaryFiles } from '@zukhruf/fs';
import { Command } from '@zukhruf/process';
import { WriteAheadLog, open } from '@zukhruf/sqlite-open';

import { Notifications } from '../index.ts';
import { hear, startProgram } from './program.ts';

test('a wait for notifications that its signal ends rejects with what the listener program heard, by series', async (t) => {
  await using folder = await new TemporaryFiles().directory('notify-');
  const path = `${folder.path}/app.sqlite`;
  const stop = new AbortController();
  await using listener = await startProgram(path, {
    signal: AbortSignal.any([t.signal, stop.signal]),
  });
  await using sender = await startProgram(path, { signal: t.signal });
  listener.do({ do: 'listen', channel: 'jobs' });
  await listener.printedOne((p) => p.event === 'listened');
  sender.do({ do: 'notify', channel: 'jobs', payloads: ['a0', 'a1', 'b0'] });
  await listener.heard(3);

  const stalled = listener.heard(4);
  stop.abort();

  await assert.rejects(stalled, (error: Error) => {
    assert.equal(
      error.message,
      [
        `program ${String(listener.pid)} waited for 4 notifications and heard 3`,
        '  series "a": 2, last "a1"',
        '  series "b": 1, last "b0"',
        'its other events: ready, listened',
      ].join('\n'),
    );
    assert.equal(error.cause, stop.signal.reason);
    return true;
  });
});

test('a wait for a printed line that its signal ends rejects with the events the program printed', async (t) => {
  await using folder = await new TemporaryFiles().directory('notify-');
  const path = `${folder.path}/app.sqlite`;
  const stop = new AbortController();
  await using program = await startProgram(path, {
    signal: AbortSignal.any([t.signal, stop.signal]),
  });
  program.do({ do: 'listen', channel: 'jobs' });
  program.do({ do: 'unlisten', channel: 'jobs' });
  await program.printedOne((p) => p.event === 'unlistened');

  const stalled = program.printedOne((p) => p.event === 'sent');
  stop.abort();

  await assert.rejects(stalled, {
    message: [
      `program ${String(program.pid)} waited for a printed line that (p) => p.event === 'sent' accepts`,
      'its other events: ready, listened, unlistened',
    ].join('\n'),
  });
});

test('a wait of a program whose command failed rejects at once with the command and its error', async (t) => {
  await using folder = await new TemporaryFiles().directory('notify-');
  const path = `${folder.path}/app.sqlite`;
  await using holder = await startProgram(path, { signal: t.signal });
  await using sender = await startProgram(path, {
    signal: t.signal,
    busyTimeout: 100,
  });
  holder.do({ do: 'hold the write lock' });
  await holder.printedOne((p) => p.event === 'locked');

  sender.do({ do: 'notify', channel: 'jobs', payloads: ['a0'] });
  const failure = {
    cause: new Error('Its command "notify" failed: Error: database is locked'),
  };
  await assert.rejects(
    sender.printedOne((p) => p.event === 'sent'),
    failure,
  );
  await assert.rejects(sender.heard(1), failure);
  holder.do({ do: 'release the write lock' });
});

test('a wait of the test process for notifications that its signal ends rejects with what it heard, by series', async (t) => {
  await using folder = await new TemporaryFiles().directory('notify-');
  const path = `${folder.path}/app.sqlite`;
  using listenerConnection = open(path, {
    journal: new WriteAheadLog({ synchronous: 'full' }),
  });
  await using listener = new Notifications(
    new SqliteDatabase(listenerConnection),
    { clock: globalThis },
  );
  const heard = hear(listener);
  await listener.listen('jobs');
  using senderConnection = open(path, {
    journal: new WriteAheadLog({ synchronous: 'full' }),
  });
  await using sender = new Notifications(new SqliteDatabase(senderConnection), {
    clock: globalThis,
  });
  for (const payload of ['r0-0', 'r0-1', 'r1-0'])
    sender.notify('jobs', payload);
  await heard.count(3, { signal: t.signal });

  const stop = new AbortController();
  const stalled = heard.count(4, { signal: stop.signal });
  stop.abort();

  await assert.rejects(stalled, {
    message: [
      'the test process waited for 4 notifications and heard 3',
      '  series "r0-": 2, last "r0-1"',
      '  series "r1-": 1, last "r1-0"',
      'its errors: none',
    ].join('\n'),
  });
});

test('a test that times out in a wait for notifications prints what the listener program heard', async (t) => {
  await using folder = await new TemporaryFiles().directory('notify-');
  const file = `${folder.path}/stalls.test.mjs`;
  // The arrangement runs before the test, so the test's timeout of 1 ms ends
  // only the wait that can never resolve.
  await writeFile(
    file,
    `
import { test } from 'node:test';
import { startProgram } from ${JSON.stringify(new URL('program.ts', import.meta.url).href)};

const path = ${JSON.stringify(`${folder.path}/app.sqlite`)};
const stop = new AbortController();
await using listener = await startProgram(path, { signal: stop.signal });
await using sender = await startProgram(path, { signal: stop.signal });
listener.do({ do: 'listen', channel: 'jobs' });
await listener.printedOne((p) => p.event === 'listened');
sender.do({ do: 'notify', channel: 'jobs', payloads: ['a0', 'a1', 'b0'] });
await listener.heard(3);
await test('stalls', { timeout: 1 }, async (t) => {
  t.signal.addEventListener('abort', () => stop.abort(t.signal.reason));
  await listener.heard(4);
});
`,
  );

  const run = await new Command(
    process.execPath,
    ['--test', '--test-reporter=spec', file],
    // node:test marks its own children: without the mark removed, the child
    // runs no test file.
    {
      env: Object.fromEntries(
        Object.entries(process.env).filter(
          ([name]) => name !== 'NODE_TEST_CONTEXT',
        ),
      ),
      clock: globalThis,
    },
  ).run({ signal: t.signal });

  assert.match(run.output, /test timed out after 1ms/);
  assert.match(
    run.output,
    /program \d+ waited for 4 notifications and heard 3\n {2}series "a": 2, last "a1"\n {2}series "b": 1, last "b0"\nits other events: ready, listened\n/,
  );
});
