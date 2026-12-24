import assert from 'node:assert/strict';
import { chmod, mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import {
  defineEvlog,
  initLogger,
  toLoggerConfig,
  toMiddlewareOptions,
} from 'evlog';
import { readFsLogs } from 'evlog/fs';
import { type EvlogVariables, evlog } from 'evlog/hono';
import { Hono } from 'hono';

import { TemporaryFiles } from '@zukhruf/fs';

import { FileSink, serverPreset } from './index.ts';

describe('FileSink', () => {
  test('the events of requests are written whole into a folder that only its owner can open', async () => {
    await using root = await new TemporaryFiles().directory('evlog-file-');
    try {
      const directory = join(root.path, 'logs');
      const file = new FileSink({
        directory,
        maxFiles: 7,
        maxBytesPerFile: 2 ** 20,
      });
      const config = defineEvlog({
        extends: serverPreset(),
        service: 'api',
        silent: true,
        plugins: [file.plugin()],
      });
      initLogger(toLoggerConfig(config));
      const app = new Hono<EvlogVariables>();
      app.use(evlog(toMiddlewareOptions(config)));
      app.get('/patients/:id', (c) => {
        c.var.log.set({ patient: { id: 7 } });
        return c.text('ok');
      });
      await app.request('/patients/7');

      await file.flush();

      assert.equal((await stat(directory)).mode & 0o777, 0o700);
      assert.partialDeepStrictEqual(
        await Array.fromAsync(readFsLogs({ dir: directory })),
        [{ service: 'api', path: '/patients/7', patient: { id: 7 } }],
      );
    } finally {
      initLogger();
    }
  });

  test('a folder that already exists keeps its own mode', async () => {
    await using root = await new TemporaryFiles().directory('evlog-file-');
    const directory = join(root.path, 'logs');
    await mkdir(directory);
    await chmod(directory, 0o755);

    await using file = new FileSink({
      directory,
      maxFiles: 7,
      maxBytesPerFile: 2 ** 20,
    });

    assert.ok(file instanceof FileSink);
    assert.equal((await stat(directory)).mode & 0o777, 0o755);
  });
});
