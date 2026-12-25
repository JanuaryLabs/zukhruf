import type { ChildProcess } from 'node:child_process';
import { addAbortListener } from 'node:events';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { Socket } from 'node:net';
import { isAbsolute, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';

import { type Options, execa } from 'execa';

import {
  type Clock,
  Latch,
  type Referable,
  untilAborted,
} from '@zukhruf/async';

import type { Completed, End, Environment } from './end.ts';
import { errorCode } from './error-code.ts';
import {
  type Missing,
  type NotExecutable,
  type Refused,
  findFile,
  refused,
} from './file.ts';
import { KEEPER, environmentFixes } from './keeper.ts';
import { KeptOutput, endOutput, readRest } from './kept-output.ts';
import {
  ProgramNotExecutableError,
  ProgramNotFoundError,
  SpawnRefusedError,
  type StartError,
  WorkingDirectoryError,
} from './start-error.ts';
import {
  Output,
  StartedProcess,
  type StderrOption,
  type StdinOption,
  type StdoutOption,
} from './started-process.ts';
import { signalGroup, stopGroup } from './stop.ts';

/** What `run()` and `start()` of a command read: the command with its defaults. */
export interface Target {
  readonly file: string;
  readonly args: readonly string[];
  readonly env: Environment;
  readonly clock: Clock;
  readonly cwd: string | undefined;
  /**
   * Milliseconds from SIGTERM to SIGKILL, of the keeper and of a stop, and from
   * the end of the group to the close of the outputs and the IPC channel, of a
   * stop.
   */
  readonly grace: number;
  /** Names the process in each error. */
  readonly name: string;
}

export interface Run {
  readonly input: string | Uint8Array | undefined;
  readonly signal: AbortSignal | undefined;
  /** An IPC channel to a Node.js target. */
  readonly ipc: boolean;
}

/**
 * Waits until the process is ready, and gives what it waited for: the members
 * that the ready form adds to the started process.
 */
export type ReadyWait<Found extends object> = (
  started: StartedProcess,
) => Promise<Found>;

export interface Launch<Found extends object> {
  readonly stdin: StdinOption;
  readonly stdout: StdoutOption;
  readonly stderr: StderrOption;
  readonly signal: AbortSignal | undefined;
  /** Resolves when the process is ready; undefined: ready at the start. */
  readonly ready: ReadyWait<Found> | undefined;
  /**
   * Opens an IPC channel to a Node.js target and gets the child in the tick
   * of the spawn, before a message can arrive with no listener.
   */
  readonly channel: ((child: ChildProcess) => void) | undefined;
}

/** Runs the target to its end, and gives its end and its output. */
export async function runUnderKeeper(
  target: Target,
  { input, signal, ipc }: Run,
): Promise<Completed> {
  signal?.throwIfAborted();
  if (process.platform === 'win32')
    return runOnWindows(target, { input, signal, ipc });
  const { subprocess, exit, cwd } = await spawnUnderKeeper(target, signal, {
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe', 'pipe'],
    ...(input === undefined ? {} : { input }),
    ipc,
    all: true,
    stripFinalNewline: false,
    maxBuffer: Infinity,
  });
  const endChannel = channelEnder(subprocess.nodeChildProcess);
  const stopped =
    signal === undefined || subprocess.pid === undefined
      ? undefined
      : stopOnAbort(target, subprocess.pid, exit.wait(), signal);
  // The run rejects and gives no output, and a process outside the group can
  // hold the outputs and the IPC channel for ever.
  void stopped?.promise.then(() => {
    subprocess.stdout.destroy();
    subprocess.stderr.destroy();
    endChannel();
  });
  const result = await subprocess;
  if (signal?.aborted) {
    await stopped?.promise;
    throw signal.reason;
  }
  stopped?.[Symbol.dispose]();
  if (neverStarted(result))
    throw await startError(target, cwd, refused(result.cause));
  return completedFrom(result);
}

export interface Launched<
  Found extends object,
  Stdin extends Writable | null = Writable | null,
> {
  readonly started: StartedProcess<Stdin>;
  /** What `ready` gave; undefined with no `ready`. */
  readonly found: Found | undefined;
}

/** Starts the target, and resolves when it is ready (ADR 0006). */
export function startUnderKeeper<Found extends object>(
  target: Target,
  launch: Launch<Found> & { readonly stdin: 'pipe' },
): Promise<Launched<Found, Writable>>;
export function startUnderKeeper<Found extends object>(
  target: Target,
  launch: Launch<Found>,
): Promise<Launched<Found>>;
export async function startUnderKeeper<Found extends object>(
  target: Target,
  { stdin, stdout, stderr, signal, ready, channel }: Launch<Found>,
): Promise<Launched<Found>> {
  signal?.throwIfAborted();
  const { subprocess, exit, cwd } = await spawnUnderKeeper(target, signal, {
    stdio: [
      stdin,
      stdout === 'stream' ? 'pipe' : stdout,
      stderr === 'stream' ? 'pipe' : stderr,
      'pipe',
    ],
    ipc: channel !== undefined,
    buffer: false,
  });
  const endChannel = channelEnder(subprocess.nodeChildProcess);
  const pid = subprocess.pid;
  if (pid === undefined)
    throw await startError(target, cwd, refused((await subprocess).cause));
  const groupGone = new Latch();
  const stop = async () => {
    await stopGroup(pid, exit.wait(), {
      grace: target.grace,
      clock: target.clock,
    });
    groupGone.open();
  };
  void groupGone.wait().then(async () => {
    const limit = target.clock.setTimeout(() => {
      for (const output of [subprocess.stdout, subprocess.stderr])
        if (output instanceof Socket) void endOutput(output);
      endChannel();
    }, target.grace);
    await subprocess;
    target.clock.clearTimeout(limit);
  });
  const kept = (name: 'stdout' | 'stderr') => {
    const source: unknown = subprocess[name];
    if (!(source instanceof Readable)) return null;
    const stream = new KeptOutput(source);
    void groupGone.wait().then(() => {
      stream.readOn(target.name, name);
    });
    return stream;
  };
  const lined = stdout === 'pipe' ? kept('stdout') : null;
  const tailed: unknown = stderr === 'pipe' ? subprocess.stderr : null;
  const output = new Output(
    lined ?? new KeptOutput(Readable.from([])),
    tailed instanceof Readable ? tailed : null,
  );
  // A caller can wait for `ended` before it reads the lines, so what the program
  // left in the pipe must not hold the pipe open.
  void exit.wait().then(async () => {
    lined?.readAhead(output.readline);
    await Promise.all(
      [subprocess.stdout, subprocess.stderr]
        .filter((pipe) => pipe instanceof Socket)
        .map((pipe) => readRest(pipe)),
    );
    output.programRead.abort();
  });
  const streams = {
    stdout: stdout === 'stream' ? kept('stdout') : null,
    stderr: stderr === 'stream' ? kept('stderr') : null,
  };
  try {
    channel?.(subprocess.nodeChildProcess);
  } catch (error) {
    await stop();
    throw error;
  }
  const started = new StartedProcess(
    {
      pid,
      stdin: subprocess.stdin instanceof Writable ? subprocess.stdin : null,
      output,
      ...streams,
      // Node's own kill: false once Node reaped the program, and no SIGKILL
      // timer, which execa's kill adds after a SIGTERM.
      signal: (name, to) =>
        to === 'group'
          ? signalGroup(pid, name)
          : subprocess.nodeChildProcess.kill(name),
      handles: () => loopHandles(subprocess.nodeChildProcess),
    },
    { exit, ended: subprocess.then(() => exit.wait()) },
    { name: target.name, stop },
  );
  if (signal !== undefined) {
    const onAbort = () => void started.stop();
    signal.addEventListener('abort', onAbort, { once: true });
    void started.ended.then(() => signal.removeEventListener('abort', onAbort));
  }
  if (ready === undefined) {
    // The spawn awaited, so the signal can have aborted before its listener.
    if (signal?.aborted === true) {
      await started.stop();
      throw signal.reason;
    }
    return { started, found: undefined };
  }
  try {
    return { started, found: await untilAborted(ready(started), signal) };
  } catch (error) {
    await started.stop();
    throw signal?.aborted === true ? signal.reason : error;
  }
}

/**
 * What of the child keeps this program running: the child, its open pipes, of
 * which the lifeline is one, and its IPC channel. `ref()` of a destroyed
 * socket holds nothing and adds a listener that never fires, so it is left out.
 * So is a disconnected channel: Node.js can keep it open after a stop, for as
 * long as a process outside the group holds it (abandonChannel).
 */
function loopHandles(child: ChildProcess): Referable[] {
  const pipes = child.stdio
    .filter((stream) => stream instanceof Socket)
    .filter((socket) => !socket.destroyed);
  return child.connected && child.channel
    ? [child, ...pipes, child.channel]
    : [child, ...pipes];
}

/**
 * The `sleep` that the keeper waits the grace with: on this process's PATH,
 * else on the target's, else none, and the keeper sends SIGKILL right after
 * SIGTERM. The search never stops a start: a host whose PATH holds only the
 * programs it runs still starts them.
 */
async function graceSleep(
  env: Record<string, string>,
  cwd: string,
): Promise<string> {
  for (const [from, folder] of [
    // '.' and not process.cwd(), which throws once that folder is deleted.
    [process.env, '.'],
    [env, cwd],
  ] as const) {
    // Each other answer is "no sleep on this PATH", a refusal too: the grace
    // is optional, so try the next, then wait no grace.
    const found = await findFile('sleep', from, folder);
    if (found.kind === 'found') return found.path;
  }
  return '';
}

/**
 * Starts the file of the target under the keeper (ADR 0004): with the
 * environment of the target and nothing else (ADR 0003), detached, so the
 * keeper, and the program that it becomes, leads its own process group. The
 * folder is resolved, a null byte is refused, and the file is found, in that
 * order, or the start rejects with a `StartError` that names the target; then
 * the `sleep` of the keeper's grace (graceSleep), whose absence only drops the
 * grace. An abort of `signal` during that search starts nothing.
 * `options` give the stdio up to fd 3, the lifeline, and how execa keeps the
 * output. The parent closes its end of the lifeline when the program exits,
 * so the watcher of the keeper sees its end and exits.
 * `exit` opens then with the end, whatever still holds the outputs.
 */
async function spawnUnderKeeper<const O extends Options>(
  target: Target,
  signal: AbortSignal | undefined,
  options: O,
) {
  const env = definedEnvironment(target.env);
  const cwd = startFolder(target);
  const nullByte = nullByteIn(target, env);
  if (nullByte !== undefined) throw await startError(target, cwd, nullByte);
  const found = await findFile(target.file, env, cwd);
  if (found.kind !== 'found') throw await startError(target, cwd, found);
  const sleep = await graceSleep(env, cwd);
  signal?.throwIfAborted();
  // In an object: a ResultPromise is a thenable, which an async function would await.
  const subprocess = execa(
    '/bin/sh',
    [
      '-c',
      KEEPER,
      'keeper',
      String(target.grace / 1000),
      sleep,
      '/usr/bin/env',
      ...environmentFixes(env),
      found.path,
      ...target.args,
    ],
    {
      ...options,
      env,
      extendEnv: false,
      cwd,
      detached: true,
      cleanup: false,
      reject: false,
    },
  );
  const exit = new Latch<End>();
  subprocess.nodeChildProcess.once('exit', (exitCode, name) => {
    subprocess.stdio[3]?.destroy();
    exit.open(
      endFrom({ exitCode: exitCode ?? undefined, signal: name ?? undefined }),
    );
  });
  return { subprocess, exit, cwd };
}

/**
 * Gives the function that ends the IPC channel of a child whose group is gone;
 * with no channel, it does nothing. Build it in the tick of the spawn, before a
 * 'disconnect' can come. It also runs by itself at the 'close' of the child,
 * when the other end of the channel has closed.
 *
 * After `disconnect()`, Node.js holds back its 'disconnect' while it has half a
 * message, or a handle that the child has not acknowledged, and then never
 * emits it. It does the same with such a handle when the other end closes.
 * execa and a waiting `next()` need that event, and no supported API closes
 * such a channel (ADR 0020).
 */
function channelEnder(child: ChildProcess): () => void {
  let open = child.connected;
  child.once('disconnect', () => {
    open = false;
  });
  const end = () => {
    if (child.connected) child.disconnect();
    // After the 'disconnect' of Node.js, which waits in the same queue.
    process.nextTick(() => {
      // Node.js waits for the rest of half a message with a listener of this
      // reserved event, and closes the channel at any value.
      if (open) child.emit('internalMessage', {});
      if (open) abandonChannel(child);
    });
  };
  child.once('close', end);
  return end;
}

/**
 * Ends each wait for a channel that Node.js keeps open and reads on, until the
 * handle is acknowledged or the other end closes. Neither may keep this program
 * running, end it, or bring a second 'disconnect'.
 */
function abandonChannel(child: ChildProcess): void {
  child.channel?.unref();
  const onError = (error: Error) => {
    // Node.js emits it when the other end closes.
    if (errorCode(error) === 'ERR_IPC_DISCONNECTED') return;
    // As with no listener: this one must not hide an error.
    if (child.listenerCount('error') === 1) throw error;
  };
  // First, so that a `once` listener of the caller still counts.
  child.prependListener('error', onError);
  child.once('close', () => {
    child.off('error', onError);
  });
  child.emit('disconnect');
  child.removeAllListeners('disconnect');
}

/**
 * The absolute folder that the target starts in. Only a target with no `cwd`,
 * or a relative one, needs the folder of this program, which can be deleted.
 */
function startFolder({ name, cwd = '.' }: Target): string {
  if (isAbsolute(cwd)) return cwd;
  let own: string;
  try {
    own = process.cwd();
  } catch (cause) {
    throw new WorkingDirectoryError(
      name,
      cwd,
      'its folder is looked up from the folder of this program, which is gone or closed to this user',
      { cause },
    );
  }
  return resolve(own, cwd);
}

/** The environment without the names whose value is undefined. */
function definedEnvironment(env: Environment): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
}

/**
 * Windows has no POSIX sh and no process groups, so no keeper: execa starts
 * the file itself (it finds .cmd files and PATHEXT), and stops the process
 * tree with forceKillAfterDelay and killDescendants on its own timers. A
 * start that fails is a spawn error here, so the trial tells it apart
 * (ADR 0002). The process does not end yet with a parent that is killed.
 * Not proven on Windows: backlog #6161.
 */
async function runOnWindows(
  target: Target,
  { input, signal, ipc }: Run,
): Promise<Completed> {
  const env = definedEnvironment(target.env);
  const cwd = startFolder(target);
  const nullByte = nullByteIn(target, env);
  if (nullByte !== undefined) throw await startError(target, cwd, nullByte);
  const result = await execa(target.file, target.args, {
    env,
    extendEnv: false,
    cwd,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    ...(input === undefined ? {} : { input }),
    ...(signal === undefined ? {} : { cancelSignal: signal }),
    ipc,
    forceKillAfterDelay: target.grace,
    killDescendants: true,
    reject: false,
    all: true,
    stripFinalNewline: false,
    maxBuffer: Infinity,
  });
  if (signal?.aborted) throw signal.reason;
  if (neverStarted(result)) {
    const refusal = refused(result.cause);
    throw await startError(
      target,
      cwd,
      errorCode(refusal.cause) === 'ENOENT'
        ? {
            kind: 'missing',
            why: `there is no program ${target.file}. Install it, or correct its path.`,
            cause: refusal.cause,
          }
        : refusal,
    );
  }
  return completedFrom(result);
}

/**
 * Whether the process never started: execa failed and the result has no exit
 * code and no signal, as at a spawn that the system refuses (`E2BIG` for
 * arguments past its limit, `EAGAIN`, `ENOMEM`, or on Windows `ENOENT`). Such
 * a run would else read as exit code 0 with no output.
 */
function neverStarted(result: {
  readonly failed: boolean;
  readonly exitCode?: number | undefined;
  readonly signal?: NodeJS.Signals | undefined;
}): boolean {
  return (
    result.failed &&
    result.exitCode === undefined &&
    result.signal === undefined
  );
}

/**
 * The refusal of a null byte, which ends a string in the system. Node.js and
 * execa refuse it too, but their error quotes the value, which can be a
 * secret, so this looks before them and names only the place. The file counts
 * too: on Windows execa joins it and the arguments into the one string that
 * Node quotes. The cause has the `code` of Node's error.
 */
function nullByteIn(
  { file, args }: Target,
  env: Record<string, string>,
): Refused | undefined {
  const texts = [
    { place: 'file', text: file },
    ...args.map((text, index) => ({ place: `args[${index}]`, text })),
    ...Object.entries(env).map(([name, value]) => ({
      place: `env[${JSON.stringify(name)}]`,
      text: name + value,
    })),
  ];
  const held = texts.find(({ text }) => text.includes('\0'));
  if (held === undefined) return undefined;
  return {
    kind: 'refused',
    cause: Object.assign(
      new TypeError(
        `${held.place} holds a null byte, which no program can receive`,
      ),
      { code: 'ERR_INVALID_ARG_VALUE' },
    ),
  };
}

/**
 * The leaf of a start that failed (ADR 0017). It looks at the folder first,
 * and only now: a folder that the process cannot enter gives the same codes as
 * a missing program, also for a relative file, and a good start pays nothing.
 */
async function startError(
  target: Target,
  cwd: string,
  failure: Missing | NotExecutable | Refused,
): Promise<StartError> {
  const { name, file } = target;
  try {
    // The slash asks for a folder, so a file gives ENOTDIR.
    await access(`${cwd}/`, constants.X_OK);
  } catch (cause) {
    return new WorkingDirectoryError(
      name,
      cwd,
      `it cannot enter its folder ${cwd}`,
      { cause },
    );
  }
  const { cause } = failure;
  switch (failure.kind) {
    case 'missing':
      return new ProgramNotFoundError(name, file, failure.why, { cause });
    case 'not-executable':
      return new ProgramNotExecutableError(name, failure.path, failure.why, {
        cause,
      });
    case 'refused':
      return new SpawnRefusedError(name, failure.cause);
  }
}

/** Stops the group of the program at an abort of `signal`. */
function stopOnAbort(
  target: Target,
  pgid: number,
  programExited: Promise<unknown>,
  signal: AbortSignal,
): { promise: Promise<void> } & Disposable {
  const stop: PromiseWithResolvers<void> = Promise.withResolvers();
  // Also calls the listener when the signal aborted during the spawn.
  const listening = addAbortListener(signal, () => {
    stopGroup(pgid, programExited, {
      grace: target.grace,
      clock: target.clock,
    }).then(stop.resolve, stop.reject);
  });
  return {
    promise: stop.promise,
    [Symbol.dispose]: () => listening[Symbol.dispose](),
  };
}

function completedFrom(result: {
  readonly stdout: string;
  readonly stderr: string;
  readonly all: string;
  readonly exitCode?: number | undefined;
  readonly signal?: NodeJS.Signals | undefined;
}): Completed {
  return {
    ...endFrom(result),
    stdout: result.stdout,
    stderr: result.stderr,
    output: result.all,
  };
}

function endFrom(result: {
  readonly exitCode?: number | undefined;
  readonly signal?: NodeJS.Signals | undefined;
}): End {
  return result.signal === undefined
    ? { exitCode: result.exitCode ?? 0 }
    : { signal: result.signal };
}
