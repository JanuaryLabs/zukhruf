import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import {
  copyFile,
  mkdir,
  readFile,
  realpath,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { describe } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { Launchd } from '@zukhruf/launchd';
import { test } from '@zukhruf/parameterized-test';
import { Command, ExitError } from '@zukhruf/process';
import { waitFor } from '@zukhruf/testing/async';

import { Client } from './index.ts';

// An app bundle whose main executable is a clone of this Node binary. A
// script would run as /bin/sh, and macOS refuses to launch a copy of an Apple
// binary such as /bin/sleep outside its path (launch constraints, macOS 13).
async function app(folder: string): Promise<void> {
  await mkdir(join(folder, 'Contents', 'MacOS'), { recursive: true });
  await copyFile(
    process.execPath,
    join(folder, 'Contents', 'MacOS', 'probe'),
    constants.COPYFILE_FICLONE,
  );
  await writeFile(
    join(folder, 'Contents', 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>probe</string>
<key>CFBundleIdentifier</key><string>com.zukhruf.tcc.probe</string>
<key>CFBundleName</key><string>Probe</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSUIElement</key><true/>
</dict></plist>
`,
  );
}

// The pid that a process of the app wrote to `file`. The app writes its own
// pid, since a pgrep of its executable can print more than one line, and the
// number of two lines is NaN. Until the app writes it, the read fails with an
// error that names the file, and a wait that ends without a pid carries that
// error as its cause (#5838).
async function started(file: string): Promise<number> {
  const pid = Number(await readFile(file, 'utf8'));
  assert.ok(Number.isInteger(pid), `${file} holds no pid`);
  assert.ok(pid > 0, `${file} holds no pid`);
  return pid;
}

describe('the client of a process', () => {
  test('a process that has ended has no client', async (t) => {
    // Arrange
    const node = new Command(process.execPath, ['--eval', ''], {
      env: process.env,
      clock: globalThis,
    });
    await using started = await node.start({ signal: t.signal });
    await started.ended;
    const { pid } = started;

    // Act and assert
    assert.throws(() => Client.responsibleFor(pid), RangeError);
  });

  test('a process that launchd starts is its own client, an executable', async (t) => {
    // Arrange
    const launchd = Launchd.agents({ clock: globalThis });
    const service = launchd.service('com.zukhruf.tcc.responsible-client');

    try {
      await launchd.install({
        Label: service.label,
        ProgramArguments: ['/bin/sleep', '600'],
        RunAtLoad: true,
      });
      // launchd starts the job through xpcproxy, which then runs the program
      // in the same process: wait until ps shows /bin/sleep there.
      const { pid } = await waitFor(
        async () => {
          const state = await service.state();
          assert.equal(state.state, 'running');
          const ps = await new Command(
            '/bin/ps',
            ['-o', 'comm=', '-p', String(state.pid)],
            { env: process.env, clock: globalThis },
          ).run();
          if (ps.exitCode !== 0) throw new ExitError('ps', ps);
          assert.equal(ps.stdout.trim(), '/bin/sleep');
          return state;
        },
        { signal: t.signal, interval: 100 },
      );

      // Act
      const client = Client.responsibleFor(pid);

      // Assert
      assert.deepEqual(
        { type: client.type, path: client.path, name: client.name },
        { type: 'executable', path: '/bin/sleep', name: '/bin/sleep' },
      );
    } finally {
      await service.uninstall();
    }
  });

  void test.each(
    [
      { case: 'an app', folders: ['Probe.app'] },
      {
        case: 'an app inside the folder of another app',
        folders: ['Outer.app', 'Contents', 'Helpers', 'Probe.app'],
      },
    ],
    (row) =>
      test(`${row.case} that LaunchServices opens is its own client, a bundle`, async (t) => {
        // Arrange
        await using scratch = await new TemporaryFiles().directory('tcc-');
        const folder = await realpath(scratch.path);
        const bundle = join(folder, ...row.folders);
        await app(bundle);
        const pidFile = join(folder, 'app.pid');
        const open = await new Command(
          '/usr/bin/open',
          [
            '-g',
            '-n',
            bundle,
            '--args',
            '--eval',
            `require('node:fs').writeFileSync(process.argv[1], String(process.pid));
setTimeout(() => {}, 600_000);`,
            pidFile,
          ],
          { env: process.env, clock: globalThis },
        ).run();
        if (open.exitCode !== 0) throw new ExitError('open', open);
        const pid = await waitFor(() => started(pidFile), {
          signal: t.signal,
          interval: 100,
        });

        try {
          // Act
          const client = Client.responsibleFor(pid);

          // Assert
          assert.deepEqual(
            { type: client.type, path: client.path, name: client.name },
            { type: 'bundle', path: bundle, name: 'Probe' },
          );
        } finally {
          process.kill(pid);
        }
      }),
  );

  test('a process that an app starts has the app as its client', async (t) => {
    // Arrange: the app starts /bin/sleep and writes its own pid and the
    // child's to files.
    await using scratch = await new TemporaryFiles().directory('tcc-');
    const folder = await realpath(scratch.path);
    const bundle = join(folder, 'Probe.app');
    await app(bundle);
    const appPidFile = join(folder, 'app.pid');
    const childPidFile = join(folder, 'child.pid');
    const open = await new Command(
      '/usr/bin/open',
      [
        '-g',
        '-n',
        bundle,
        '--args',
        '--eval',
        `const child = require('node:child_process').spawn('/bin/sleep', ['600'], { stdio: 'ignore' });
require('node:fs').writeFileSync(process.argv[1], String(process.pid));
require('node:fs').writeFileSync(process.argv[2], String(child.pid));
setTimeout(() => {}, 600_000);`,
        appPidFile,
        childPidFile,
      ],
      { env: process.env, clock: globalThis },
    ).run();
    if (open.exitCode !== 0) throw new ExitError('open', open);
    const parent = await waitFor(() => started(appPidFile), {
      signal: t.signal,
      interval: 100,
    });
    const child = await waitFor(() => started(childPidFile), {
      signal: t.signal,
      interval: 100,
    });

    try {
      // Act
      const client = Client.responsibleFor(child);

      // Assert
      assert.deepEqual(
        { type: client.type, path: client.path, name: client.name },
        { type: 'bundle', path: bundle, name: 'Probe' },
      );
    } finally {
      process.kill(child);
      process.kill(parent);
    }
  });
});
