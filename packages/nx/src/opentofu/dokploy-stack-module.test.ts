import assert from 'node:assert/strict';
import { cp } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command } from '@zukhruf/process';

import { tofuOnPath } from '../testing/tofu.ts';

// The dokploy-stack OpenTofu module that each Dokploy host calls at ref=main
// (ADR 0015). Its own tests are the .tftest.hcl files beside it; this test
// runs them on a copy, so tofu init writes nothing into the source tree.
const moduleFolder = fileURLToPath(
  new URL('../../opentofu/dokploy-stack', import.meta.url),
);

test(
  'the dokploy-stack module is formatted, validates and passes its tofu tests',
  { skip: tofuOnPath ? false : 'tofu is not on PATH' },
  async () => {
    await using folder = await new TemporaryFiles().directory(
      'zukhruf-dokploy-stack-',
    );
    const copy = join(folder.path, 'dokploy-stack');
    await cp(moduleFolder, copy, {
      recursive: true,
      filter: (source) => !source.includes('.terraform'),
    });

    // Each step needs the one before it (init before validate and test), so
    // the steps run in order in one test and the first failure stops them.
    const tofu = async (...args: string[]) => {
      const run = await new Command('tofu', args, {
        env: process.env,
        clock: globalThis,
        cwd: copy,
      }).run();

      assert.equal(
        run.exitCode,
        0,
        `tofu ${args.join(' ')}\n${run.stdout}${run.stderr}`,
      );
    };
    await tofu('fmt', '-check', '-diff', '-recursive');
    await tofu('init', '-input=false', '-no-color');
    await tofu('validate', '-no-color');
    await tofu('test', '-no-color');
  },
);
