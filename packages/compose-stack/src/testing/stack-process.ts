import assert from 'node:assert/strict';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command } from '@zukhruf/process';

import type { StartSettings } from '../index.ts';
import { IMAGES } from './engine.ts';

/** The variables that select the engine of this test run, and the options of its Node.js. */
const CHILD_VARIABLES = Object.fromEntries(
  [
    'HOME',
    'PATH',
    'DOCKER_HOST',
    'DOCKER_CONTEXT',
    'DOCKER_CONFIG',
    'NODE_OPTIONS',
  ].flatMap((key) => {
    const value = process.env[key];
    return value === undefined ? [] : [[key, value]];
  }),
);

/** A process with an owner and a `ComposeStack` of its own, whose stack runs until the process ends. */
export async function stackProcess(
  shop: { readonly file: string; readonly logDirectory: string },
  labels: Record<string, string>,
  signal: AbortSignal,
  {
    name = 'process',
    ...settings
  }: Pick<StartSettings, 'variables'> & { readonly name?: string } = {},
) {
  const program = `
    import { createInterface } from 'node:readline';
    import { Docker } from ${JSON.stringify(import.meta.resolve('@zukhruf/docker'))};
    import { DockerOwner } from ${JSON.stringify(import.meta.resolve('@zukhruf/docker-reaper'))};
    import { ComposeStack } from ${JSON.stringify(new URL('../index.ts', import.meta.url).href)};
    const { env: environment } = process;
    const docker = await Docker.connect({ clock: globalThis, environment });
    const owner = new DockerOwner({ docker, images: ${JSON.stringify(IMAGES)}, labels: ${JSON.stringify(labels)}, clock: globalThis });
    const stacks = new ComposeStack({ owner, environment, clock: globalThis, name: ${JSON.stringify(name)}, files: [${JSON.stringify(shop.file)}] });
    for await (const _line of createInterface({ input: process.stdin })) {
      await stacks.start(${JSON.stringify({ ...settings, logDirectory: shop.logDirectory })});
      console.log('started');
    }`;
  await using stack = new AsyncDisposableStack();
  // A killed process removes none of its temporary files.
  const { path: TMPDIR } = stack.use(
    await new TemporaryFiles().directory('compose-stack-test-'),
  );
  const child = stack.use(
    await new Command(
      process.execPath,
      ['--input-type=module', '--eval', program],
      {
        name: 'the process',
        env: { ...CHILD_VARIABLES, TMPDIR },
        clock: globalThis,
      },
    ).start({ stderr: 'inherit', signal }),
  );
  const disposal = stack.move();
  const lines = child.lines()[Symbol.asyncIterator]();
  return {
    /** Where the process has its temporary files. */
    temporary: TMPDIR,
    async start() {
      child.stdin.write('start\n');
      assert.equal((await lines.next()).value, 'started');
    },
    async kill() {
      child.signal('SIGKILL');
      await child.ended;
    },
    [Symbol.asyncDispose]: () => disposal.disposeAsync(),
  };
}
