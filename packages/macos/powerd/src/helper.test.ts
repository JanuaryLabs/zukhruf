import assert from 'node:assert/strict';
import { copyFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';
import { waitFor } from '@zukhruf/testing/async';

import { PowerHelper } from './index.ts';

// The helper that the project's helper target builds; the test target depends
// on it, so these tests run on a Mac (root ADR 0005).
const built = join(
  import.meta.dirname,
  '..',
  'dist',
  'helper',
  'zukhruf-power-events',
);

async function output(file: string, args: readonly string[]): Promise<string> {
  const { stdout } = await new Command(file, args, {
    env: {},
    clock: globalThis,
  }).run();
  return stdout;
}

async function running(path: string): Promise<boolean> {
  const { exitCode } = await new Command('/usr/bin/pgrep', ['-f', path], {
    env: {},
    clock: globalThis,
  }).run();
  return exitCode === 0;
}

/** A copy of the helper at its own path, so pgrep finds only this test's process. */
async function copyOfHelper(folder: string): Promise<string> {
  const path = join(folder, 'zukhruf-power-events');
  await copyFile(built, path);
  return path;
}

describe('zukhruf-power-events', { concurrency: true }, () => {
  test('the state matches what pmset reads from macOS', async () => {
    await using power = await new PowerHelper(built).start();

    const source = /Now drawing from '(.+)'/.exec(
      await output('/usr/bin/pmset', ['-g', 'ps']),
    )?.[1];
    const capabilities = await output('/usr/bin/pmset', ['-g', 'systemstate']);
    assert.equal(
      power.state.source,
      { 'AC Power': 'ac', 'Battery Power': 'battery', 'UPS Power': 'ups' }[
        source ?? ''
      ],
    );
    assert.equal(
      power.state.system,
      /Current System Capabilities are:.*Graphics/.test(capabilities)
        ? 'fullWake'
        : 'darkWake',
    );
    assert.ok(
      ['nominal', 'fair', 'serious', 'critical'].includes(power.state.thermal),
    );
  });

  test('the helper ends when the monitor is disposed', async (t) => {
    await using folder = await new TemporaryFiles().directory('powerd-');
    const path = await copyOfHelper(folder.path);
    const power = await new PowerHelper(path).start();
    power.on('error', (error) => assert.fail(error));
    assert.equal(await running(path), true);

    await power[Symbol.asyncDispose]();

    await waitFor(async () => assert.equal(await running(path), false), {
      signal: t.signal,
    });
  });

  test('the helper runs from an app bundle under its own signature', async () => {
    await using folder = await new TemporaryFiles().directory('powerd-');
    const helpers = join(folder.path, 'Probe.app', 'Contents', 'Helpers');
    await mkdir(helpers, { recursive: true });
    const path = await copyOfHelper(helpers);
    // An ad hoc signature with the hardened runtime stands in for an app's
    // Developer ID, which CI does not hold.
    await output('/usr/bin/codesign', [
      '--force',
      '--options',
      'runtime',
      '--sign',
      '-',
      path,
    ]);

    await using power = await new PowerHelper(path).start();

    assert.ok(
      ['fullWake', 'darkWake'].includes(power.state.system),
      power.state.system,
    );
  });
});
