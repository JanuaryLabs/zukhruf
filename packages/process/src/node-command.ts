import type { ChildProcess } from 'node:child_process';

import { Latch } from '@zukhruf/async';

import {
  type CommandOptions,
  type RunOptions,
  type Starting,
  targetOf,
} from './command.ts';
import type { Completed } from './end.ts';
import {
  type ReadyWait,
  type Target,
  runUnderKeeper,
  startUnderKeeper,
} from './launch.ts';
import {
  Channel,
  type MessageMatch,
  type NodeProcess,
  type ReadyMessage,
  StartedNodeProcess,
} from './node-process.ts';
import type { ReadyLine } from './started-process.ts';

export interface NodeCommandOptions extends CommandOptions {
  /** Node.js flags before the source. */
  readonly nodeOptions?: readonly string[];
}

export interface NodeStartOptions extends Starting {
  /** 'inherit' writes to the stderr of this program (ADR 0011). */
  readonly stderr?: 'pipe' | 'ignore' | 'inherit';
  /** Gets the child before it can send, for example to join it to a coordinator. */
  readonly admit?: (child: ChildProcess) => void;
  readonly ready?:
    { readonly line: string | RegExp } | { readonly message: MessageMatch };
}

/** JavaScript source to run as a module in its own Node.js, with an IPC channel (ADR 0007). */
export class NodeCommand {
  readonly #target: Target;

  /** The name is argv[1] of the source; with no name, it is the file of Node.js, as for a command. */
  constructor(
    source: string,
    { nodeOptions = [], ...options }: NodeCommandOptions,
  ) {
    const name = options.name ?? process.execPath;
    this.#target = targetOf(
      process.execPath,
      [...nodeOptions, '--input-type=module', '--eval', source, name],
      { ...options, name },
    );
  }

  /** Runs the source to its end, with an IPC channel, and gives its end and its output. */
  run({ input, signal }: RunOptions = {}): Promise<Completed> {
    return runUnderKeeper(this.#target, { input, signal, ipc: true });
  }

  /** Starts the source, and resolves at its ready line, which the process gives as `readyLine` (ADR 0006). */
  start(
    options: NodeStartOptions & {
      readonly ready: { readonly line: string | RegExp };
    },
  ): Promise<NodeProcess & ReadyLine>;
  /** Starts the source, and resolves at its ready message, which the process gives as `readyMessage` (ADR 0006). */
  start(
    options: NodeStartOptions & {
      readonly ready: { readonly message: MessageMatch };
    },
  ): Promise<NodeProcess & ReadyMessage>;
  /** Starts the source, and resolves when it is ready (ADR 0006). */
  start(options?: NodeStartOptions): Promise<NodeProcess>;
  async start(options: NodeStartOptions = {}): Promise<NodeProcess> {
    const { ready } = options;
    const channel = new Latch<Channel>();
    const { started, found } = await startUnderKeeper(this.#target, {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: options.stderr ?? 'pipe',
      signal: options.signal,
      ready: ready === undefined ? undefined : this.#readyWait(ready, channel),
      channel: (child) => {
        channel.open(new Channel(child));
        options.admit?.(child);
      },
    });
    return Object.assign(
      new StartedNodeProcess(started, await channel.wait()),
      found,
    );
  }

  #readyWait(
    ready: NonNullable<NodeStartOptions['ready']>,
    channel: Latch<Channel>,
  ): ReadyWait<ReadyLine | ReadyMessage> {
    if ('line' in ready) return (launched) => launched.ready(ready.line);
    return async (launched) => {
      const opened = await channel.wait();
      const readyMessage = await opened.next(
        ready.message,
        launched,
        undefined,
        'it was ready',
      );
      return { readyMessage };
    };
  }
}
