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

/** What the process says when a command ended. */
interface Reply {
  readonly outcome: string;
  /** What its temporary directory held at that moment. */
  readonly temporary: readonly string[];
}

function isReply(value: unknown): value is Reply {
  return (
    typeof value === 'object' &&
    value !== null &&
    'outcome' in value &&
    typeof value.outcome === 'string' &&
    'temporary' in value &&
    Array.isArray(value.temporary) &&
    value.temporary.every((each) => typeof each === 'string')
  );
}

/** A process with an owner and a `ComposeStack` of its own. It starts one more stack at each `start()` and keeps it until `dispose()`. */
export async function stackProcess(
  shop: { readonly file: string; readonly logDirectory: string },
  labels: Record<string, string>,
  signal: AbortSignal,
  {
    name = 'process',
    ...settings
  }: Omit<StartSettings, 'logDirectory'> & { readonly name?: string } = {},
) {
  const program = `
    import { readdirSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { createInterface } from 'node:readline';
    import { Docker } from ${JSON.stringify(import.meta.resolve('@zukhruf/docker'))};
    import { DockerOwner } from ${JSON.stringify(import.meta.resolve('@zukhruf/docker-reaper'))};
    import { ComposeStack } from ${JSON.stringify(new URL('../index.ts', import.meta.url).href)};
    const { env: environment } = process;
    const docker = await Docker.connect({ clock: globalThis, environment });
    const owner = new DockerOwner({ docker, images: ${JSON.stringify(IMAGES)}, labels: ${JSON.stringify(labels)}, clock: globalThis });
    const stacks = new ComposeStack({ owner, environment, clock: globalThis, name: ${JSON.stringify(name)}, files: [${JSON.stringify(shop.file)}] });
    const abort = new AbortController();
    const started = [];
    const commands = {
      start: async () => {
        started.push(await stacks.start(${JSON.stringify({ ...settings, logDirectory: shop.logDirectory })}, { signal: abort.signal }));
        return 'started';
      },
      dispose: async () => {
        for (const stack of started.splice(0)) await stack[Symbol.asyncDispose]();
        return 'disposed';
      },
    };
    for await (const line of createInterface({ input: process.stdin })) {
      if (line === 'abort') abort.abort('aborted');
      else
        void commands[line]().catch(String).then((outcome) =>
          console.log(JSON.stringify({ outcome, temporary: readdirSync(tmpdir()) })));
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
  const send = (command: string) => child.stdin.write(`${command}\n`);
  const replied = async (outcome: string) => {
    const next = await lines.next();
    const reply: unknown = next.done === true ? {} : JSON.parse(next.value);
    if (!isReply(reply))
      throw new Error(`No reply of the process: ${JSON.stringify(reply)}`);
    assert.equal(reply.outcome, outcome);
    return reply;
  };
  return {
    /** Where the process has its temporary files. */
    temporary: TMPDIR,
    /** Sends the start and does not wait for its end. */
    begin: () => void send('start'),
    start() {
      send('start');
      return replied('started');
    },
    /** Aborts the start that `begin()` sent, and waits until it rejected. */
    abort() {
      send('abort');
      return replied('aborted');
    },
    dispose() {
      send('dispose');
      return replied('disposed');
    },
    async kill() {
      child.signal('SIGKILL');
      await child.ended;
    },
    [Symbol.asyncDispose]: () => disposal.disposeAsync(),
  };
}
