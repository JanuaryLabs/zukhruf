import { constants } from 'node:fs';
import { access, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { basename, delimiter, join } from 'node:path';

import { TemporaryFiles, isErrno } from '@zukhruf/fs';
import { Command, ProgramNotFoundError } from '@zukhruf/process';

import type {
  EnvironmentValue,
  ProgramCommand,
  Reached,
  Start,
  UnknownProgramCommand,
  Word,
} from '../index.ts';
import type { ShellVariant } from '../shell-variant.ts';

/** A shell the oracle runs a line in. */
export type RealShellName = 'bash' | 'zsh' | 'dash';

/** The variant the walk reads a line in to model each shell. */
export const VARIANT_OF: Readonly<Record<RealShellName, ShellVariant>> = {
  bash: 'bash',
  zsh: 'zsh',
  dash: 'posix',
};

/** A shell found on this machine, at the version the walk models. */
export interface FoundShell {
  readonly kind: 'found';
  readonly name: RealShellName;
  readonly path: string;
}
/** A shell the oracle cannot run here, and why. */
interface MissingShell {
  readonly kind: 'missing';
  readonly name: RealShellName;
  readonly reason: string;
}
export type RealShell = FoundShell | MissingShell;

/**
 * What a row gives the shells beside its line. The shells start in `/start` of a temporary
 * tree, with HOME `/home/me`, PATH `/bin` and the row's `environment` exported, and nothing
 * else: the start the walk gets from `walkStart`.
 */
export interface OracleStart {
  /** Exported variables beside PATH and HOME. */
  readonly environment?: Readonly<Record<string, string>>;
  /** Folders to make under `/start`. */
  readonly folders?: readonly string[];
  /** Programs that exit 1; every other program exits 0. */
  readonly failing?: readonly string[];
  /** The variables each program reports from its environment. */
  readonly variables?: readonly string[];
}

/** One program the shell started: what a stub on PATH recorded. */
export interface Ran {
  /** The name the shell looked up on PATH. */
  readonly program: string;
  /** The words after the program's own. */
  readonly args: readonly string[];
  /** The folder the program started in: its PWD where that names it, else the physical one. */
  readonly cwd: string;
  /** Each variable of `OracleStart.variables`: its value, or null where it is not in the environment. */
  readonly variables: ReadonlyMap<string, string | null>;
}

/**
 * The wrappers a row may run for real, each with the owner whose build the walk's grammar
 * reads. What they start stays a stub. sudo, su, ssh, doas and chroot never run for real: their
 * oracle is the walk's grammar against the owner's source (ADR 0015).
 */
export const REAL_OWNERS = {
  timeout: 'GNU coreutils',
  gtimeout: 'GNU coreutils',
  nohup: 'GNU coreutils',
  nice: 'GNU coreutils',
  stdbuf: 'GNU coreutils',
  setsid: 'util-linux',
  xargs: 'GNU findutils',
  find: 'GNU findutils',
  watch: 'procps-ng',
  time: 'GNU Time',
  busybox: 'BusyBox',
  npm: 'npm 12',
  npx: 'npm 12',
} as const;
export type RealProgram = keyof typeof REAL_OWNERS;
type Owner = (typeof REAL_OWNERS)[RealProgram];

/** The wrappers of a row that run for real, each with the owner the walk's grammar reads. */
export type RealPrograms = {
  readonly [P in RealProgram]?: (typeof REAL_OWNERS)[P];
};

// The first line `--version` prints in each owner's build, and `--help` in BusyBox's, which
// has no --version.
const VERSION_LINE: Readonly<Record<Owner, RegExp>> = {
  'GNU coreutils': /\(GNU coreutils\)/,
  'GNU findutils': /\(GNU findutils\)/,
  'util-linux': /from util-linux /,
  'procps-ng': /from procps-ng /,
  'GNU Time': /\(GNU Time\)/,
  BusyBox: /^BusyBox v/,
  'npm 12': /^12\./,
};

/** How a shim starts a real program: the file and the words before the shell's. */
interface RealStart {
  readonly name: RealProgram;
  readonly file: string;
  readonly argv: readonly string[];
}
/** The real programs of a row, found on this machine at the owner the walk reads. */
interface FoundPrograms {
  readonly kind: 'found';
  readonly programs: readonly RealStart[];
}
/** A real program of a row that this machine lacks, or has from another owner, and why. */
interface MissingProgram {
  readonly kind: 'missing';
  readonly reason: string;
}

/** A real program that this platform never ships under that name, and why. */
interface ElsewhereProgram {
  readonly kind: 'elsewhere';
  readonly reason: string;
}

// gtimeout is Homebrew's name for GNU timeout on macOS; Linux names it timeout.
const PLATFORM_OF: Partial<Record<string, NodeJS.Platform>> = {
  gtimeout: 'darwin',
};

const ALL_STUBS: FoundPrograms = { kind: 'found', programs: [] };

/**
 * Finds each program of `real` on the PATH of this process, from the owner the row names:
 * the first line of its `--version` names that owner (npm's gives its version, 12), and of
 * its `--help` for BusyBox. A program not installed, or from another owner, makes the row's
 * programs missing with the reason; a name this platform never ships (PLATFORM_OF) makes
 * them elsewhere.
 */
export async function findPrograms(
  real: RealPrograms,
  signal: AbortSignal,
): Promise<FoundPrograms | MissingProgram | ElsewhereProgram> {
  const programs: RealStart[] = [];
  for (const [name, owner] of Object.entries(real)) {
    if (!isRealProgram(name)) continue;
    const platform = PLATFORM_OF[name];
    if (platform !== undefined && platform !== process.platform)
      return {
        kind: 'elsewhere',
        reason: `${name} is a name of ${platform}, not of ${process.platform}`,
      };
    const path = await onPath(name);
    if (path === undefined)
      return { kind: 'missing', reason: `${name} is not installed` };
    // npm turns on Node's compile cache, which would write under this process's TMPDIR.
    const run = await output(
      path,
      [owner === 'BusyBox' ? '--help' : '--version'],
      { ...process.env, NODE_DISABLE_COMPILE_CACHE: '1' },
      signal,
      process.cwd(),
    );
    const [version = ''] = run.stdout.split('\n');
    if (!VERSION_LINE[owner].test(version))
      return {
        kind: 'missing',
        reason: `the walk reads ${name} of ${owner}, this machine has ${JSON.stringify(version)}`,
      };
    // npm's bin is a script whose shebang finds node on PATH, which holds only the stubs.
    programs.push(
      owner === 'npm 12'
        ? { name, file: process.execPath, argv: ['node', path] }
        : { name, file: path, argv: [name] },
    );
  }
  return { kind: 'found', programs };
}

function isRealProgram(name: string): name is RealProgram {
  return Object.hasOwn(REAL_OWNERS, name);
}

// The first file named `name` on the PATH of this process that it may run, as execvp finds
// it: a shell's `command -v` gives a keyword (time) or a builtin instead.
async function onPath(name: string): Promise<string | undefined> {
  for (const folder of (process.env['PATH'] ?? '').split(delimiter)) {
    const file = join(folder, name);
    try {
      await access(file, constants.X_OK);
      return file;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES'].some((code) => isErrno(error, code)))
        throw error;
    }
  }
  return undefined;
}

// The folder tree of each run, under the temporary root, as the walk sees it from `/`.
const TREE = ['start', 'home/me', 'bin', 'tmp', 'a/b', 'a/x', 'a/y', 'b/c'];
// The programs that run for real: a nested shell, and env.
const SHELLS = new Set(['bash', 'rbash', 'zsh', 'dash', 'sh', 'env']);

/**
 * Finds `name` on the PATH of this process and checks the version the walk models: bash 5.3,
 * zsh 5.9, any dash (it prints no version). A shell not installed, or at another version, is
 * missing with the reason.
 */
export async function findShell(
  name: RealShellName,
  signal: AbortSignal,
): Promise<RealShell> {
  const probes: Readonly<
    Record<RealShellName, readonly [readonly string[], string]>
  > = {
    bash: [['-c', 'printf "%s\\n" "$BASH_VERSION"; command -v bash'], '5.3.'],
    zsh: [['-f', '-c', 'print -r -- $ZSH_VERSION; command -v zsh'], '5.9'],
    dash: [['-c', 'echo dash; command -v dash'], 'dash'],
  };
  const [args, wanted] = probes[name];
  try {
    const run = await output(name, args, process.env, signal, process.cwd());
    const [version = '', path = ''] = run.stdout.trim().split('\n');
    if (run.code !== 0 || path === '')
      return { kind: 'missing', name, reason: `${name} did not start` };
    if (!version.startsWith(wanted))
      return {
        kind: 'missing',
        name,
        reason: `the walk models ${name} ${wanted}, this machine has ${version}`,
      };
    // A system startup file the shell reads before the line (zsh reads /etc/zshenv even with
    // -f, and NixOS's sets PATH) would let a name reach a real program instead of a stub.
    const kept = await output(
      path,
      [...args.slice(0, -1), 'printf "%s" "$PATH"'],
      { PATH: '/shell-oracle-path' },
      signal,
      process.cwd(),
    );
    if (kept.stdout !== '/shell-oracle-path')
      return {
        kind: 'missing',
        name,
        reason: `a startup file of ${name} sets PATH to ${kept.stdout}`,
      };
    return { kind: 'found', name, path };
  } catch (error) {
    if (error instanceof ProgramNotFoundError)
      return { kind: 'missing', name, reason: `${name} is not installed` };
    throw error;
  }
}

/** The start the walk gets for a row: the one the shells start with. */
export function walkStart(start: OracleStart): Start {
  return {
    cwd: '/start',
    environment: {
      variables: new Map<string, EnvironmentValue>([
        ['HOME', { kind: 'set', value: '/home/me' }],
        ['PATH', { kind: 'set', value: '/bin' }],
        ['TMPDIR', { kind: 'set', value: '/tmp' }],
        ...Object.entries(start.environment ?? {}).map(
          ([name, value]): [string, EnvironmentValue] => [
            name,
            { kind: 'set', value },
          ],
        ),
      ]),
      rest: 'unset',
    },
  };
}

/**
 * Runs `line` in `shell` in a temporary tree, with a stub on PATH for each word of the line
 * that can name a program, and gives each program the shell started, in order. A stub records
 * its name, words, folder and the row's variables, and runs nothing; a nested bash, rbash,
 * zsh, dash or sh and env are the real ones, with the same PATH. Each program of `real`
 * records its start as a stub does, then runs for real, so the programs it starts are stubs;
 * real npm runs offline in a project in `/start`. The paths under the tree read as from `/`.
 */
export async function runIn(
  shell: FoundShell,
  line: string,
  start: OracleStart,
  signal: AbortSignal,
  real: FoundPrograms = ALL_STUBS,
): Promise<readonly Ran[]> {
  await using tree = await new TemporaryFiles().directory('shell-oracle-');
  const root = tree.path;
  const log = join(root, 'ran.jsonl');
  for (const folder of [
    ...TREE,
    ...(start.folders ?? []).map((name) => `start/${name}`),
  ])
    await mkdir(join(root, folder), { recursive: true });
  await symlink(join(root, 'a/b'), join(root, 'l2'));
  const variables = start.variables ?? [];
  const stubs = [
    ...new Set(line.match(/[a-z_][\w.+-]*/gi) ?? []).difference(SHELLS),
  ];
  for (const name of stubs)
    await writeFile(
      join(root, 'bin', name),
      stub(log, name, variables, {
        kind: 'exit',
        status: start.failing?.includes(name) ? 1 : 0,
      }),
      { mode: 0o755 },
    );
  for (const program of real.programs)
    await writeFile(
      join(root, 'bin', program.name),
      stub(log, program.name, variables, {
        kind: program.name === 'watch' ? 'watch' : 'exec',
        start: program,
      }),
      { mode: 0o755 },
    );
  if (real.programs.some(({ name }) => name === 'npm' || name === 'npx'))
    await npmProject(root, stubs);
  // A nested zsh reads no startup file, as the line's own, so none can change its PATH.
  if (shell.name === 'zsh')
    await writeFile(
      join(root, 'bin', 'zsh'),
      `#!/bin/sh\nexec ${shell.path} -f "$@"\n`,
      { mode: 0o755 },
    );
  else await symlink(shell.path, join(root, 'bin', shell.name));
  // bash is restricted where the name it starts with is rbash.
  if (shell.name === 'bash')
    await symlink(shell.path, join(root, 'bin', 'rbash'));
  await symlink('/bin/sh', join(root, 'bin', 'sh'));
  // env is the real one, as a nested shell is: a stub env would not start the program of
  // `env A=1 git push`, so the row would not show it.
  await symlink('/usr/bin/env', join(root, 'bin', 'env'));
  await output(
    shell.path,
    shell.name === 'zsh' ? ['-f', '-c', line] : ['-c', line],
    {
      PATH: join(root, 'bin'),
      HOME: join(root, 'home/me'),
      // npm turns on Node's compile cache, which writes under TMPDIR, as bash does a
      // here-document too long for a pipe.
      TMPDIR: join(root, 'tmp'),
      ...start.environment,
    },
    signal,
    join(root, 'start'),
  );
  const text = await readFile(log, 'utf8').catch((error: unknown) => {
    if (isErrno(error, 'ENOENT')) return '';
    throw error;
  });
  const virtual = (value: string) =>
    value === root ? '/' : value.replaceAll(root, '');
  return text
    .split('\n')
    .filter((entry) => entry !== '')
    .map((entry) => {
      const record: unknown = JSON.parse(entry);
      if (!isRecord(record))
        throw new TypeError(`shell oracle: a stub wrote ${entry}`);
      return {
        program: record.program,
        args: record.args.map((word) => virtual(word)),
        cwd: virtual(record.cwd),
        variables: new Map(
          variables.map((name, index) => {
            const value = record.variables[index] ?? null;
            return [name, value === null ? null : virtual(value)];
          }),
        ),
      };
    });
}

/**
 * What `line` prints in `shell`, started in a new folder that holds an empty file of each name
 * of `files`, with HOME `/home/me`, PATH `/bin` and `environment` exported, and nothing else.
 * No stub is on PATH, so the line may name builtins and functions only.
 */
export async function printedIn(
  shell: FoundShell,
  line: string,
  environment: Readonly<Record<string, string>>,
  files: readonly string[],
  signal: AbortSignal,
): Promise<string> {
  await using folder = await new TemporaryFiles().directory('shell-oracle-');
  for (const name of files) await writeFile(join(folder.path, name), '');
  const run = await output(
    shell.path,
    shell.name === 'zsh' ? ['-f', '-c', line] : ['-c', line],
    { PATH: '/bin', HOME: '/home/me', ...environment },
    signal,
    folder.path,
  );
  return run.stdout;
}

// Runs a program to its end and gives its exit code and stdout.
async function output(
  file: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  signal: AbortSignal,
  cwd: string,
): Promise<{ readonly code: number | undefined; readonly stdout: string }> {
  const run = await new Command(file, args, {
    env,
    clock: globalThis,
    cwd,
  }).run({ signal });
  return { code: run.exitCode, stdout: run.stdout };
}

interface StubRecord {
  readonly program: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly variables: readonly (string | null)[];
}

function isRecord(value: unknown): value is StubRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record: Partial<Record<keyof StubRecord, unknown>> = value;
  return (
    typeof record.program === 'string' &&
    typeof record.cwd === 'string' &&
    Array.isArray(record.args) &&
    record.args.every((arg) => typeof arg === 'string') &&
    Array.isArray(record.variables) &&
    record.variables.every((item) => item === null || typeof item === 'string')
  );
}

/**
 * What a stub does after it records its start: exit with a status; start the real program
 * in its place (execve), with the same words, folder and environment; or start real watch
 * and end it once the first program it started has recorded its start, since watch runs its
 * command until it is killed (or after 10 s, where its command starts no recorded program).
 * procps-ng 4.0.6 on NixOS stops after one run when its stdin is at EOF, but Ubuntu 26.04's
 * watch ran on for 300 s in CI 50305182749, so the bound stays. ncurses refuses to start
 * watch with no TERM, so watch gets TERM=dumb.
 */
type AfterRecord =
  | { readonly kind: 'exit'; readonly status: number }
  | { readonly kind: 'exec' | 'watch'; readonly start: RealStart };

function afterRecord(log: string, after: AfterRecord): string {
  switch (after.kind) {
    case 'exit':
      return `process.exitCode = ${after.status};`;
    case 'exec':
      return `process.execve(${JSON.stringify(after.start.file)}, [...${JSON.stringify(after.start.argv)}, ...process.argv.slice(2)], process.env);`;
    case 'watch':
      return `const { spawn } = require('node:child_process');
const { statSync } = require('node:fs');
const recorded = statSync(${JSON.stringify(log)}).size;
const child = spawn(${JSON.stringify(after.start.file)}, process.argv.slice(2), {
  argv0: 'watch',
  stdio: 'inherit',
  detached: true,
  env: { ...process.env, TERM: 'dumb' },
});
let ended = false;
const end = () => {
  ended = true;
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {}
};
const poll = setInterval(() => {
  if (statSync(${JSON.stringify(log)}).size > recorded) end();
}, 10);
const cap = setTimeout(end, 10_000);
child.on('exit', (code) => {
  clearInterval(poll);
  clearTimeout(cap);
  process.exitCode = ended ? 0 : (code ?? 1);
});`;
  }
}

/**
 * A project in `/start` for real npm: its package.json, a local bin for each stub, which npm
 * exec runs without the registry, and a user config that keeps npm offline, with its cache in
 * the tree and a registry no request reaches.
 */
async function npmProject(root: string, stubs: readonly string[]) {
  await writeFile(
    join(root, 'start/package.json'),
    '{ "name": "start", "version": "1.0.0", "private": true }\n',
  );
  await mkdir(join(root, 'start/node_modules/.bin'), { recursive: true });
  for (const name of stubs)
    if (name !== 'npm' && name !== 'npx')
      await symlink(
        join(root, 'bin', name),
        join(root, 'start/node_modules/.bin', name),
      );
  await writeFile(
    join(root, 'home/me/.npmrc'),
    [
      'offline=true',
      `cache=${join(root, 'npm-cache')}`,
      'registry=http://127.0.0.1:9/',
      'update-notifier=false',
      'audit=false',
      'fund=false',
      'logs-max=0',
      '',
    ].join('\n'),
  );
}

// A Node script that appends one JSON line per start to `log`, then does `after`.
function stub(
  log: string,
  name: string,
  variables: readonly string[],
  after: AfterRecord,
): string {
  return `#!${process.execPath}
'use strict';
const { appendFileSync, realpathSync } = require('node:fs');
const cwd = process.cwd();
let pwd = process.env.PWD;
try {
  if (pwd === undefined || realpathSync(pwd) !== cwd) pwd = cwd;
} catch {
  pwd = cwd;
}
appendFileSync(${JSON.stringify(log)}, JSON.stringify({
  program: ${JSON.stringify(name)},
  args: process.argv.slice(2),
  cwd: pwd,
  variables: ${JSON.stringify(variables)}.map((name) => process.env[name] ?? null),
}) + '\\n');
${afterRecord(log, after)}
`;
}

type SimpleCommand = ProgramCommand | UnknownProgramCommand;

// One word of a program's argv as the walk knows it: its value, or any number of fields.
type Field =
  { readonly kind: 'value'; readonly value: string } | { readonly kind: 'any' };

const pattern = (word: Word): Field =>
  word.kind === 'known'
    ? { kind: 'value', value: word.value }
    : { kind: 'any' };

/**
 * The programs of `ran` that no simple command of `reached` explains: every fact the walk
 * knows of the command equals the program's, and a fact it does not know passes against
 * any value. A command explains the program it names, and, where the shell started a wrapper,
 * the wrapper with the words after it. Where the walk yields a script it does not read, or a
 * command that may be shadowed, a program none of its commands explains may come from it, so
 * none is unexplained.
 */
export function unexplained(
  ran: readonly Ran[],
  reached: readonly Reached[],
): readonly Ran[] {
  if (
    reached.some(
      (item) =>
        item.kind === 'unwalked' ||
        (item.kind === 'program' && item.mayBeShadowed),
    )
  )
    return [];
  const commands = reached.filter(
    (item): item is SimpleCommand =>
      item.kind === 'program' || item.kind === 'unknown-program',
  );
  return ran.filter(
    (program) => !commands.some((command) => explains(command, program)),
  );
}

function explains(command: SimpleCommand, program: Ran): boolean {
  if (command.place.kind === 'remote') return false;
  // The shell starts the first wrapper that is a program (a builtin one, exec or command,
  // starts the next). The words the walk gives a wrapper are those it read, which npm's
  // parser may reorder, so a wrapper the shell started is matched by its name alone.
  if (command.wrappers.some((wrapper) => wrapper.name === program.program))
    return true;
  const words: Field[] = [
    command.kind === 'program'
      ? { kind: 'value', value: basename(command.program.value) }
      : pattern(command.program),
    ...command.args.map((word) => pattern(word)),
  ];
  if (!matches(words, [program.program, ...program.args])) return false;
  const place = command.place;
  if (place.cwd !== null && place.cwd !== program.cwd) return false;
  return [...program.variables].every(([name, value]) =>
    agrees(
      place.environment.variables.get(name) ??
        (place.environment.rest === 'unset'
          ? { kind: 'unset' }
          : { kind: 'maybe-unset' }),
      value,
    ),
  );
}

// Whether a program's variable agrees with what the walk knows of it.
function agrees(known: EnvironmentValue, value: string | null): boolean {
  switch (known.kind) {
    case 'set':
      return value === known.value;
    case 'unset':
      return value === null;
    case 'unknown':
      return value !== null;
    case 'maybe-unset':
      return true;
  }
}

// Whether `args` can be the fields: a known field is one word of its value, and an unknown
// field any number of words.
function matches(fields: readonly Field[], args: readonly string[]): boolean {
  const [field, ...rest] = fields;
  if (field === undefined) return args.length === 0;
  if (field.kind === 'any')
    return (
      args.some((_, index) => matches(rest, args.slice(index))) ||
      matches(rest, [])
    );
  const [arg, ...after] = args;
  if (arg === undefined) return false;
  return arg === field.value && matches(rest, after);
}
