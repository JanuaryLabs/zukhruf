import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { untilAborted } from '@zukhruf/async';
import { type PipedProcess, Command as ProcessCommand } from '@zukhruf/process';
import { open } from '@zukhruf/sqlite-open';

import type { Notification, Notifications } from '../index.ts';
import type { NotificationsThread } from '../thread/index.ts';

/** The package index, for a program's `import`. */
const packageIndex = new URL('../index.ts', import.meta.url).href;
/** The thread form's index, for a program's `import`. */
const threadIndex = new URL('../thread/index.ts', import.meta.url).href;

/** Which form of the notifications a program holds. */
export type ProgramForm = 'main thread' | 'thread';

/** What a program printed: one JSON object a line. */
export type Printed = Record<string, unknown> & { readonly event: string };

/** What a program does: a JSON object a line on its standard input. */
export type Command =
  | { do: 'listen'; channel: string }
  | { do: 'unlisten'; channel: string }
  /** Sends `count` notifications, each in its own transaction; with `turns: 'microtask'` one a microtask, else all in one run of code. */
  | {
      do: 'notify';
      channel: string;
      payloads: string[];
      turns?: 'microtask';
    }
  /** Notifies and inserts a row of `jobs` in one transaction, then throws: the transaction rolls back. */
  | { do: 'roll back'; channel: string; payload: string }
  /** Notifies and inserts a row of `jobs` in one transaction; prints `committed`, or `failed` with the error. */
  | { do: 'notify with a job'; channel: string; payload: string }
  /** Notifies, and dies by SIGKILL inside the COMMIT, before the wakes. */
  | { do: 'notify and die'; channel: string; payload: string }
  /** Notifies, then stops reading its input and does not dispose, so only its own handles keep it alive. */
  | { do: 'notify and leave'; channel: string; payload: string }
  /** Notifies and disposes in the same run of code. */
  | { do: 'notify and dispose'; channel: string; payload: string }
  /** Takes the write lock of the file in a BEGIN IMMEDIATE transaction; prints `locked`. */
  | { do: 'hold the write lock' }
  /** Commits that transaction; prints `released`. */
  | { do: 'release the write lock' }
  | { do: 'dispose' };

/**
 * The source of a program that holds one `Notifications`, or one
 * `NotificationsThread`, on the file and obeys commands. The thread form's
 * notify cannot join the program's transaction, so it obeys only the commands
 * that need none.
 */
function source(
  path: string,
  { maxQueuedNotifications, busyTimeout }: ProgramOptions,
  form: ProgramForm,
) {
  const make =
    form === 'thread'
      ? `new NotificationsThread({ path: ${JSON.stringify(path)}, clock: globalThis, maxQueuedNotifications: ${String(maxQueuedNotifications)} })`
      : `new Notifications(new SqliteDatabase(database), { clock: globalThis, maxQueuedNotifications: ${String(maxQueuedNotifications)} })`;
  const notify =
    form === 'thread' ? 'await notifications.notify' : 'notifications.notify';
  // A program from a file resolves a package from the file's folder, where
  // none is: it imports what the test process resolves.
  const resolved = (specifier: string) =>
    JSON.stringify(
      form === 'thread' ? import.meta.resolve(specifier) : specifier,
    );
  return `
import { subscribe } from 'node:diagnostics_channel';
import { createInterface } from 'node:readline';
import { Lock } from ${resolved('@zukhruf/async')};
import { SqliteDatabase } from ${resolved('@zukhruf/database/sqlite')};
import { Notifications } from ${JSON.stringify(packageIndex)};
import { NotificationsThread } from ${JSON.stringify(threadIndex)};
import { WriteAheadLog, open } from ${resolved('@zukhruf/sqlite-open')};
import { transaction } from ${resolved('@zukhruf/sqlite-transaction')};

const print = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const database = open(${JSON.stringify(path)}, { journal: new WriteAheadLog({ synchronous: 'full' }), timeout: ${String(busyTimeout)} });
const notifications = ${make};
database.exec('CREATE TABLE IF NOT EXISTS jobs (name TEXT NOT NULL) STRICT');
notifications.on('notification', (notification) => print({ event: 'notification', ...notification }));
notifications.on('error', (error) => print({ event: 'error', message: String(error) }));
const input = createInterface({ input: process.stdin });
const withJob = (command) => {
  database.prepare('INSERT INTO jobs VALUES (?)').run(command.payload);
  notifications.notify(command.channel, command.payload);
};
const commands = {
  async listen(command) { await notifications.listen(command.channel); print({ event: 'listened', channel: command.channel }); },
  async unlisten(command) { await notifications.unlisten(command.channel); print({ event: 'unlistened', channel: command.channel }); },
  async notify(command) {
    for (const payload of command.payloads) {
      ${notify}(command.channel, payload);
      if (command.turns === 'microtask') await null;
    }
    print({ event: 'sent' });
  },
  async 'roll back'(command) {
    try {
      transaction(database, () => { withJob(command); throw new Error('roll back'); }, { mode: 'immediate' });
    } catch {}
    print({ event: 'rolled back' });
  },
  async 'notify with a job'(command) {
    try {
      transaction(database, () => withJob(command), { mode: 'immediate' });
      print({ event: 'committed' });
    } catch (error) {
      print({ event: 'failed', name: error.name, code: error.code, message: error.message });
    }
  },
  async 'notify and die'(command) {
    // Node.js tells its subscribers in their order, so this one hears of the
    // commit before the wakes of the package do.
    subscribe('sqlite.db.query', ({ sql }) => {
      if (sql === 'COMMIT') process.kill(process.pid, 'SIGKILL');
    });
    notifications.notify(command.channel, command.payload);
  },
  async 'notify and leave'(command) {
    input.close();
    process.stdin.destroy();
    notifications.notify(command.channel, command.payload);
    print({ event: 'left' });
  },
  async 'notify and dispose'(command) {
    notifications.notify(command.channel, command.payload);
    await commands.dispose();
  },
  async 'hold the write lock'() {
    database.exec('BEGIN IMMEDIATE');
    print({ event: 'locked' });
  },
  async 'release the write lock'() {
    database.exec('COMMIT');
    print({ event: 'released' });
  },
  async dispose() {
    input.close();
    await notifications[Symbol.asyncDispose]();
    database.close();
    print({ event: 'disposed' });
  },
};
const turns = new Lock();
input.on('line', (line) => {
  const command = JSON.parse(line);
  void turns.run(async () => {
    try { await commands[command.do](command); } catch (error) { print({ event: 'error', command: command.do, message: String(error) }); }
  }, { signal: undefined });
});
print({ event: 'ready' });
`;
}

export interface Program extends AsyncDisposable {
  readonly process: PipedProcess;
  readonly pid: number;
  /** Everything the program printed so far. */
  readonly printed: readonly Printed[];
  /** The notifications that the program got so far. */
  readonly notifications: readonly Printed[];
  do(command: Command): void;
  /** Resolves with the first printed object, past or coming, that `match` accepts. Like each wait of a program, it rejects when a command of the program failed, because what it waits for may never come. */
  printedOne(match: (printed: Printed) => boolean): Promise<Printed>;
  /** Resolves when the program got `count` notifications. */
  heard(count: number): Promise<readonly Printed[]>;
  /** The address of each listener row of the program. */
  addresses(): string[];
}

export interface ProgramOptions {
  /** The limit of each wait of the program and of its disposal, for example `t.signal`. */
  signal: AbortSignal;
  maxQueuedNotifications?: number;
  /** How long the main thread's connection waits for a lock, in milliseconds; the default of `open()` when absent. */
  busyTimeout?: number;
  /** The main thread's `Notifications` by default. */
  form?: ProgramForm;
}

/**
 * Runs a program with one `Notifications` on the file at `path`, in its own
 * Node process, and resolves when it is ready. Disposing ends it: a stopped
 * program is continued and disposed; a program that does not end before
 * `signal` aborts is killed, and the socket files of its listener rows are
 * removed.
 */
export async function startProgram(
  path: string,
  options: ProgramOptions,
): Promise<Program> {
  const { signal, form = 'main thread' } = options;
  const text = source(path, options, form);
  // A program started with --eval cannot start a thread of a file, since the
  // thread inherits its --input-type: the thread form runs from a file
  // beside the database.
  const file = join(dirname(path), `program-${randomUUID()}.mjs`);
  if (form === 'thread') await writeFile(file, text);
  const started = await new ProcessCommand(
    process.execPath,
    form === 'thread' ? [file] : ['--input-type=module', '--eval', text],
    { name: 'program', env: process.env, clock: globalThis },
  ).start({
    ready: { line: JSON.stringify({ event: 'ready' }) },
    stderr: 'inherit',
    signal,
  });
  const printed: Printed[] = [];
  const watchers = new Set<() => void>();
  void (async () => {
    for await (const line of started.lines()) {
      printed.push(parsePrinted(line));
      for (const watcher of watchers) watcher();
    }
  })();
  const notifications = () =>
    printed.filter((value) => value.event === 'notification');
  const checkOrFail =
    <T>(check: () => T | undefined) =>
    () => {
      const value = check();
      const failed = printed.find((p) => p.event === 'error' && 'command' in p);
      if (value === undefined && failed !== undefined)
        throw new Error(
          `Its command ${JSON.stringify(failed['command'])} failed: ${String(failed['message'])}`,
        );
      return value;
    };
  const until = <T>(
    check: () => T | undefined,
    waited: () => string,
  ): Promise<T> =>
    stallReported(signal, watchers, checkOrFail(check), () => {
      const others = printed
        .filter((value) => value.event !== 'notification')
        .map(describeEvent);
      return [
        `program ${String(started.pid)} ${waited()}`,
        ...series(notifications().map((n) => n.payload)),
        `its other events: ${others.join(', ') || 'none'}`,
      ].join('\n');
    });
  const program: Program = {
    process: started,
    pid: started.pid,
    printed,
    get notifications() {
      return notifications();
    },
    do(command) {
      started.stdin.write(`${JSON.stringify(command)}\n`);
    },
    printedOne(match) {
      return until(
        () => printed.find(match),
        () => `waited for a printed line that ${String(match)} accepts`,
      );
    },
    heard(count) {
      return until(
        () => {
          const heard = notifications();
          return heard.length >= count ? heard : undefined;
        },
        () =>
          `waited for ${String(count)} notifications and heard ${String(notifications().length)}`,
      );
    },
    addresses() {
      return listenerAddresses(path, started.pid);
    },
    async [Symbol.asyncDispose]() {
      if (started.signal('SIGCONT')) {
        program.do({ do: 'dispose' });
        try {
          await untilAborted(started.ended, signal);
        } catch {
          started.signal('SIGKILL');
          await started.ended;
          for (const address of program.addresses())
            await rm(address, { force: true });
        }
      }
      await started[Symbol.asyncDispose]();
    },
  };
  return program;
}

/**
 * Resolves with the first value that `check` gives, now or after a watcher
 * call. When `check` throws or `signal` aborts first, rejects with an Error whose message is
 * `report()`, its cause the reason, and writes the message to stderr: a
 * node:test timeout aborts `t.signal` but reports only that the test timed
 * out, and drops the rejection.
 */
function stallReported<T>(
  signal: AbortSignal,
  watchers: Set<() => void>,
  check: () => T | undefined,
  report: () => string,
): Promise<T> {
  const found = Promise.withResolvers<T>();
  const watcher = () => {
    try {
      const value = check();
      if (value !== undefined) found.resolve(value);
    } catch (error) {
      found.reject(error);
    }
  };
  watchers.add(watcher);
  watcher();
  return untilAborted(found.promise, signal)
    .catch((reason: unknown) => {
      const stalled = new Error(report(), { cause: reason });
      process.stderr.write(`${stalled.message}\n`);
      throw stalled;
    })
    .finally(() => {
      watchers.delete(watcher);
    });
}

/** One line per series of payloads (a payload without its trailing digits): its count and its last payload. */
function series(payloads: readonly unknown[]): string[] {
  const bySeries = new Map<string, { count: number; last: string }>();
  for (const payload of payloads) {
    const text = String(payload);
    const name = text.replace(/\d+$/, '');
    const seen = bySeries.get(name);
    bySeries.set(name, { count: (seen?.count ?? 0) + 1, last: text });
  }
  return [...bySeries].map(
    ([name, { count, last }]) =>
      `  series ${JSON.stringify(name)}: ${String(count)}, last ${JSON.stringify(last)}`,
  );
}

function parsePrinted(line: string): Printed {
  const value: unknown = JSON.parse(line);
  if (
    typeof value !== 'object' ||
    value === null ||
    !('event' in value) ||
    typeof value.event !== 'string'
  )
    throw new TypeError(`The program printed ${line}, which names no event`);
  return { ...value, event: value.event };
}

function describeEvent(printed: Printed): string {
  return printed.event === 'error'
    ? `error (${String(printed['message'])})`
    : printed.event;
}

/** The address of each listener row of the process `processId` in the file at `path`. */
export function listenerAddresses(path: string, processId: number): string[] {
  using reader = open(path, { readOnly: true });
  return reader
    .prepare('SELECT address FROM zukhruf_notify_listener WHERE process_id = ?')
    .all(processId)
    .map((row) => String(row['address']));
}

/** The first of `items`, such as the address of a program with one listener; throws when there is none. */
export function first<T>(items: readonly T[]): T {
  for (const item of items) return item;
  throw new Error('There is no first item: the list is empty');
}

/** The notifications and errors that a `Notifications` of the test process gets. */
export interface Heard {
  readonly notifications: readonly Notification[];
  readonly errors: readonly unknown[];
  /** Resolves when `count` notifications came. */
  count(
    count: number,
    options: { signal: AbortSignal },
  ): Promise<readonly Notification[]>;
}

export function hear(
  notifications: Notifications | NotificationsThread,
): Heard {
  const heard: Notification[] = [];
  const errors: unknown[] = [];
  const watchers = new Set<() => void>();
  notifications.on('notification', (notification) => {
    heard.push(notification);
    for (const watcher of watchers) watcher();
  });
  notifications.on('error', (error) => {
    errors.push(error);
  });
  return {
    notifications: heard,
    errors,
    count(count, { signal }) {
      return stallReported(
        signal,
        watchers,
        () => (heard.length >= count ? heard : undefined),
        () =>
          [
            `the test process waited for ${String(count)} notifications and heard ${String(heard.length)}`,
            ...series(heard.map((n) => n.payload)),
            `its errors: ${errors.map(String).join(', ') || 'none'}`,
          ].join('\n'),
      );
    },
  };
}
