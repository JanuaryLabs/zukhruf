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
  WindowsSearch,
  findFile,
  refused,
  refusedText,
  refusedValue,
} from './file.ts';
import { Keeper } from './keeper.ts';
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
import { type Members, ProcessGroup, ProcessTree } from './stop.ts';

/** What `run()` and `start()` of a command read: the command with its defaults. */
export interface Target {
  readonly file: string;
  readonly args: readonly string[];
  readonly env: Environment;
  readonly clock: Clock;
  readonly cwd: string | undefined;
  /**
   * Milliseconds from SIGTERM to SIGKILL, of the keeper and of a stop. Also the
   * milliseconds until a stop closes the outputs and the IPC channel, once the
   * program has exited and no member of the group can run on. On Windows, the
   * first is from the kill of the tree to the kill of the program alone.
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
export async function runTarget(
  target: Target,
  { input, signal, ipc }: Run,
): Promise<Completed> {
  signal?.throwIfAborted();
  const { subprocess, members } = await spawnTarget(
    target,
    signal,
    [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    {
      ...(input === undefined ? {} : { input }),
      ipc,
      all: true,
      stripFinalNewline: false,
      maxBuffer: Infinity,
    },
  );
  const endChannel = channelEnder(subprocess.nodeChildProcess);
  const stopped =
    signal === undefined ? undefined : stopOnAbort(members, signal);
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
export function startTarget<Found extends object>(
  target: Target,
  launch: Launch<Found> & { readonly stdin: 'pipe' },
): Promise<Launched<Found, Writable>>;
export function startTarget<Found extends object>(
  target: Target,
  launch: Launch<Found>,
): Promise<Launched<Found>>;
export async function startTarget<Found extends object>(
  target: Target,
  { stdin, stdout, stderr, signal, ready, channel }: Launch<Found>,
): Promise<Launched<Found>> {
  signal?.throwIfAborted();
  const { subprocess, exit, members } = await spawnTarget(
    target,
    signal,
    [
      stdin,
      stdout === 'stream' ? 'pipe' : stdout,
      stderr === 'stream' ? 'pipe' : stderr,
    ],
    { ipc: channel !== undefined, buffer: false },
  );
  const endChannel = channelEnder(subprocess.nodeChildProcess);
  const membersStopped = new Latch();
  const stop = async () => {
    await members.stop();
    membersStopped.open();
  };
  void membersStopped.wait().then(async () => {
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
    void membersStopped.wait().then(() => {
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
      pid: members.pid,
      stdin: subprocess.stdin instanceof Writable ? subprocess.stdin : null,
      output,
      ...streams,
      // Node's own kill: false once Node reaped the program, and no SIGKILL
      // timer, which execa's kill adds after a SIGTERM.
      signal: (name, to) =>
        to === 'group'
          ? members.signal(name)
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
 * Each path of a program that the keeper needs: on this process's PATH, then on
 * the target's.
 */
async function* keeperTools(
  name: 'sleep' | 'nice',
  env: Record<string, string>,
  cwd: string,
): AsyncGenerator<string, undefined> {
  for (const [from, folder] of [
    // '.' and not process.cwd(), which throws once that folder is deleted.
    [process.env, '.'],
    [env, cwd],
  ] as const)
    for (const PATH of (from['PATH'] ?? '').split(':')) {
      // Each other answer is "not in this folder", a refusal too: try the next.
      const found = await findFile(name, { PATH }, folder);
      if (found.kind === 'found') yield found.path;
    }
  return undefined;
}

/**
 * What `/usr/bin/env` of the keeper runs to start the file at `path`. It takes
 * each operand with a `=` before the name of its utility as a variable, and all
 * after that name as arguments (POSIX XCU `env`), so such a path comes after
 * `nice -n 0`, which changes nothing and execs it.
 */
async function programOperands(
  path: string,
  env: Record<string, string>,
  cwd: string,
): Promise<readonly string[] | Refused> {
  if (!path.includes('=')) return [path];
  for await (const nice of keeperTools('nice', env, cwd))
    if (!nice.includes('=')) return [nice, '-n', '0', path];
  return refusedValue(
    'the path of the file holds "=", and only the program nice can start it, which is not on the PATH',
  );
}

/** The stdin, the stdout and the stderr of a program, as execa takes them. */
type Stdio = readonly [
  StdinOption,
  Exclude<StdoutOption, 'stream'>,
  Exclude<StderrOption, 'stream'>,
];

/** What a system needs to find the file of the target and to start it. */
interface Start {
  readonly target: Target;
  readonly env: Record<string, string>;
  /** The absolute folder that the target starts in. */
  readonly cwd: string;
  /** An abort during the search of the file starts nothing. */
  readonly signal: AbortSignal | undefined;
  /** Opens when the program that this start spawns has exited. */
  readonly exit: Latch<End>;
}

/**
 * The refusal of a variable that no environment can hold. At an empty name the
 * variable is lost, and with a `=` in its name the program gets another one. The
 * text holds the name only up to that `=`, because a caller that wrote
 * `TOKEN=secret` as the name has a value after it.
 */
function refusedName(env: Record<string, string>): Refused | undefined {
  const name = Object.keys(env).find((key) => key === '' || key.includes('='));
  if (name === undefined) return undefined;
  if (name === '') return refusedValue('env[""] has no name');
  const start = JSON.stringify(`${name.slice(0, name.indexOf('='))}=…`);
  return refusedValue(
    `env[${start}] has a name that holds "=", which ends the name of a variable`,
  );
}

/**
 * Starts the file of the target, with the environment of the target (ADR 0003)
 * and, on Windows, the two variables of windowsEnvironment. The folder is
 * resolved, a name of a variable that no environment can hold and a null byte are
 * refused, and the file is found, in that order, or the start rejects with a
 * `StartError` that names the target. `options` say how execa keeps the output.
 * `exit` opens at the exit of the program, whatever still holds the outputs.
 */
async function spawnTarget<const S extends Stdio, const O extends Options>(
  target: Target,
  signal: AbortSignal | undefined,
  stdio: S,
  options: O,
) {
  const env = definedEnvironment(target.env);
  const cwd = startFolder(target);
  const refusal =
    refusedName(env) ??
    refusedText(
      target,
      env,
      ['\0'],
      'a null byte, which no program can receive',
    );
  if (refusal !== undefined) throw await startError(target, cwd, refusal);
  const exit = new Latch<End>();
  const start: Start = { target, env, cwd, signal, exit };
  const shared = {
    ...options,
    extendEnv: false,
    cwd,
    cleanup: false,
    reject: false,
  } as const;
  const spawned =
    process.platform === 'win32'
      ? await spawnOnWindows(start, stdio, shared)
      : await spawnUnderKeeper(start, stdio, shared);
  if (spawned.kind !== 'spawned') throw await startError(target, cwd, spawned);
  const { subprocess, members } = spawned;
  subprocess.nodeChildProcess.once('exit', (exitCode, name) => {
    exit.open(
      endFrom({ exitCode: exitCode ?? undefined, signal: name ?? undefined }),
    );
  });
  // In an object: a ResultPromise is a thenable, which an async function would await.
  return { subprocess, exit, members };
}

/**
 * Finds the file of a target, and starts it under the keeper (ADR 0004):
 * detached, so the keeper, and the program that it becomes, leads its own
 * process group, with the lifeline at fd 3 after its stdio. The parent closes
 * its end of the lifeline when the program exits, so the watcher of the keeper
 * sees its end and exits. With no `sleep`, the keeper sends SIGKILL right after
 * SIGTERM, and the start goes ahead: a host whose PATH holds only the programs it
 * runs still starts them.
 */
async function spawnUnderKeeper<const S extends Stdio, const O extends Options>(
  { target, env, cwd, signal, exit }: Start,
  stdio: S,
  options: O,
) {
  const { args, grace, clock } = target;
  const found = await findFile(target.file, env, cwd);
  if (found.kind !== 'found') return found;
  const program = await programOperands(found.path, env, cwd);
  if ('kind' in program) return program;
  const { value: sleep } = await keeperTools('sleep', env, cwd).next();
  signal?.throwIfAborted();
  const keeper = new Keeper(env);
  const subprocess = execa(
    '/bin/sh',
    [
      '-c',
      keeper.script,
      'keeper',
      String(grace / 1000),
      sleep ?? '',
      ...program,
      ...args,
    ],
    {
      ...options,
      env: keeper.env,
      stdio: [...stdio, 'pipe'],
      detached: true,
    },
  );
  const { pid } = subprocess;
  if (pid === undefined) return refused((await subprocess).cause);
  void exit.wait().then(() => subprocess.stdio[3]?.destroy());
  const members = new ProcessGroup({ pid, exit, grace, clock });
  return { kind: 'spawned', subprocess, members } as const;
}

/**
 * Finds the file of a target, and starts it on Windows, which has no POSIX sh
 * and no process groups, so no keeper. execa starts an `.exe` or a `.com`
 * itself, and any other file through `cmd.exe`, with the arguments quoted for
 * it. For a script it gets the interpreter, with the script as an argument.
 *
 * Not detached: Node.js puts each child that is not detached in a job object
 * that ends with this program, so the program ends with a killed parent. What
 * the program started can live on. Not proven on Windows: backlog #6161.
 */
async function spawnOnWindows<const S extends Stdio, const O extends Options>(
  { target, env, cwd, signal, exit }: Start,
  stdio: S,
  options: O,
) {
  const { args, grace, clock } = target;
  const found = await new WindowsSearch(env, cwd).start(target.file);
  if (found.kind !== 'program' && found.kind !== 'script') return found;
  signal?.throwIfAborted();
  const [file, leading] =
    found.kind === 'script'
      ? [found.interpreter, [...found.flags, found.path]]
      : [found.path, []];
  const spawn = () =>
    execa(file, [...leading, ...args], {
      ...options,
      env: windowsEnvironment(env),
      stdio,
      killDescendants: true,
      // It waits on a timer of Node.js, not on the clock of the command.
      forceKillAfterDelay: false,
    });
  let subprocess: ReturnType<typeof spawn>;
  try {
    subprocess = spawn();
  } catch (error) {
    // The error of execa has no code, and it quotes the value. A line break in
    // the environment is no fault.
    const lineBreak = refusedText(
      { file: found.path, args },
      {},
      ['\n', '\r'],
      'a line break, which cmd.exe reads as the end of the command',
    );
    if (lineBreak === undefined) throw error;
    return lineBreak;
  }
  const { pid } = subprocess;
  if (pid === undefined) return refused((await subprocess).cause);
  const members = new ProcessTree({ pid, exit, grace, clock }, subprocess);
  return { kind: 'spawned', subprocess, members } as const;
}

/**
 * `env` with the two variables that this package adds on Windows, each unless
 * the caller names it in any letter case (ADR 0003). Without the first,
 * `cmd.exe` searches the current folder before the `PATH` for what a `.cmd` file
 * calls, so a file of that folder would run in place of the program. Without an
 * empty `PATH`, libuv gives the program the `PATH` of this program. Not proven on
 * Windows: backlog #6161.
 */
function windowsEnvironment(
  env: Record<string, string>,
): Record<string, string> {
  const named = new Set(Object.keys(env).map((name) => name.toUpperCase()));
  const added = Object.entries({
    NoDefaultCurrentDirectoryInExePath: '1',
    PATH: '',
  }).filter(([name]) => !named.has(name.toUpperCase()));
  return { ...env, ...Object.fromEntries(added) };
}

/**
 * Gives the function that ends the IPC channel of a child, for a stop to call
 * once the program has exited and no member of the group can run on; with no
 * channel, it does nothing. Build it in the tick of the spawn, before a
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

/** Stops the program and what it started at an abort of `signal`. */
function stopOnAbort(
  members: Members,
  signal: AbortSignal,
): { promise: Promise<void> } & Disposable {
  const stop: PromiseWithResolvers<void> = Promise.withResolvers();
  // Also calls the listener when the signal aborted during the spawn.
  const listening = addAbortListener(signal, () => {
    members.stop().then(stop.resolve, stop.reject);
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
