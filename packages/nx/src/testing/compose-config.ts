import assert from 'node:assert/strict';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command } from '@zukhruf/process';

/** The JSON of what Docker Compose reads from the files in a folder of their own, `root`, with `shell` as the variables of its shell. */
export async function readComposeConfig(
  files: Record<string, string>,
  signal: AbortSignal,
  shell: Record<string, string> = {},
): Promise<{ root: string; json: string; stderr: string }> {
  await using folder = await new TemporaryFiles().directory('zukhruf-nx-', {
    files,
  });
  // Only these two, so a COMPOSE_PROFILES of the machine does not win over .env.
  const { PATH, HOME } = process.env;
  const run = await new Command(
    'docker',
    ['compose', 'config', '--format', 'json'],
    { cwd: folder.path, env: { PATH, HOME, ...shell }, clock: globalThis },
  ).run({ signal });
  assert.equal(run.exitCode, 0, run.stderr);
  return { root: folder.path, json: run.stdout, stderr: run.stderr };
}
