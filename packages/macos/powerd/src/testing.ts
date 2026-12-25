import { chmodSync, writeFileSync } from 'node:fs';
import { type Server, type Socket, createServer } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

import { z } from 'zod';

import { Latch } from '@zukhruf/async';

import type { PowerState } from './power-state.ts';

export type {
  PowerSource,
  PowerState,
  SystemPowerState,
  ThermalState,
} from './power-state.ts';

const report = z.union([
  z.object({ written: z.literal(true) }),
  z.object({ read: z.string() }),
]);
const acknowledgement = z.object({ acknowledge: z.int() });

/** One start of the stand-in: its control connection, until it ends. */
interface Run {
  readonly connection: Socket;
  readonly ended: Latch;
}

/**
 * A real executable that stands in for zukhruf-power-events where macOS cannot
 * produce the case: a test cannot make a Mac sleep, dark-wake, change its
 * power source or heat up on demand (ADR 0006). PowerHelper starts it as it
 * starts the real helper, so the process start, the line protocol and the
 * acknowledgement run for real. The test gives its orders over a Unix socket
 * in the folder.
 */
export class FakePowerHelper implements AsyncDisposable {
  readonly path: string;
  readonly #statePath: string;
  readonly #server: Server;
  #state: PowerState;
  #run = new Latch<Run>();
  /** Each start, also after it ended: exited() after the end resolves at once. */
  readonly #runs: Run[] = [];
  #nextId = 1;
  readonly #written: (() => void)[] = [];
  readonly #acknowledgements = new Map<number, () => void>();
  readonly #connections = new Set<Socket>();

  /** Writes the stand-in into folder; each start of it writes state first. */
  constructor(folder: string, state: PowerState) {
    this.path = join(folder, 'zukhruf-power-events');
    this.#statePath = join(folder, 'state.json');
    this.#state = state;
    writeFileSync(this.#statePath, JSON.stringify(state));
    const socket = join(folder, 'c');
    writeFileSync(this.path, script(this.#statePath, socket));
    chmodSync(this.path, 0o755);
    this.#server = createServer((connection) => void this.#accept(connection));
    this.#server.listen(socket);
  }

  /** The helper writes a change to state, and resolves when it has written it. */
  async change(state: PowerState): Promise<void> {
    this.#save(state);
    await this.#write({ change: state });
  }

  /** The helper writes a willSleep, and resolves when the package acknowledges it. */
  async sleep(): Promise<void> {
    const from = this.#state.system;
    if (from === 'sleep')
      throw new Error(
        'the fake system sleeps already: change() it awake first',
      );
    const id = this.#nextId++;
    const acknowledged = new Latch();
    this.#acknowledgements.set(id, () => acknowledged.open());
    this.#save({ ...this.#state, system: 'sleep' });
    await this.#write({ willSleep: { id, from } });
    await acknowledged.wait();
  }

  /** The helper writes stderr and exits with code. */
  async exit(code: number, stderr = ''): Promise<void> {
    const { connection, ended } = await this.#run.wait();
    connection.write(`${JSON.stringify({ exit: { code, stderr } })}\n`);
    await ended.wait();
  }

  /** Resolves when the running stand-in has ended, as a program that disposes its monitor makes it. */
  async exited(): Promise<void> {
    const { ended } = this.#runs.at(-1) ?? (await this.#run.wait());
    await ended.wait();
  }

  #save(state: PowerState): void {
    this.#state = state;
    writeFileSync(this.#statePath, JSON.stringify(state));
  }

  async #write(line: unknown): Promise<void> {
    const { connection } = await this.#run.wait();
    const written = new Latch();
    this.#written.push(() => written.open());
    connection.write(`${JSON.stringify({ write: JSON.stringify(line) })}\n`);
    await written.wait();
  }

  async #accept(connection: Socket): Promise<void> {
    const ended = new Latch();
    this.#connections.add(connection);
    const run = { connection, ended };
    this.#runs.push(run);
    this.#run.open(run);
    try {
      for await (const line of createInterface({ input: connection })) {
        const parsed = report.parse(JSON.parse(line));
        if ('written' in parsed) this.#written.shift()?.();
        else {
          const { acknowledge } = acknowledgement.parse(
            JSON.parse(parsed.read),
          );
          this.#acknowledgements.get(acknowledge)?.();
          this.#acknowledgements.delete(acknowledge);
        }
      }
    } catch (error) {
      // The stand-in ended while the socket held a line: Linux resets the
      // socket, which is the same end.
      if (!(
        Error.isError(error) &&
        'code' in error &&
        error.code === 'ECONNRESET'
      ))
        throw error;
    } finally {
      this.#connections.delete(connection);
      this.#run = new Latch<Run>();
      ended.open();
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    const closed = new Promise((resolve) => {
      this.#server.close(resolve);
    });
    for (const connection of this.#connections) connection.destroy();
    await closed;
  }
}

function script(statePath: string, socket: string): string {
  return `#!${process.execPath}
const { readFileSync } = require('node:fs');
const net = require('node:net');
const readline = require('node:readline');

const state = JSON.parse(readFileSync(${JSON.stringify(statePath)}, 'utf8'));
const control = net.connect(${JSON.stringify(socket)});
// The state comes after the connection: a program can end the stand-in as soon
// as it has the state, and exited() learns of the end by the connection.
control.once('connect', () =>
  process.stdout.write(JSON.stringify({ state }) + '\\n'),
);
readline.createInterface({ input: control }).on('line', (line) => {
  const order = JSON.parse(line);
  if ('write' in order)
    process.stdout.write(order.write + '\\n', () =>
      control.write(JSON.stringify({ written: true }) + '\\n'),
    );
  if ('exit' in order)
    process.stderr.write(order.exit.stderr, () => process.exit(order.exit.code));
});
readline
  .createInterface({ input: process.stdin })
  .on('line', (line) => control.write(JSON.stringify({ read: line }) + '\\n'))
  .on('close', () => process.exit(0));
`;
}
