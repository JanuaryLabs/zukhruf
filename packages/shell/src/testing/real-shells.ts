import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { TemporaryFiles, isErrno } from '@zukhruf/fs';
import { Command, StartError } from '@zukhruf/process';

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
interface FoundShell {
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

// The folder tree of each run, under the temporary root, as the walk sees it from `/`.
const TREE = ['start', 'home/me', 'bin', 'a/b', 'a/x', 'a/y', 'b/c'];
// The programs that run for real: a nested shell, and env.
const SHELLS = new Set(['bash', 'zsh', 'dash', 'sh', 'env']);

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
    if (error instanceof StartError && isErrno(error.cause, 'ENOENT'))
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
 * its name, words, folder and the row's variables, and runs nothing; a nested bash, zsh, dash
 * or sh is the real one, with the same PATH. The paths under the tree read as from `/`.
 */
export async function runIn(
  shell: FoundShell,
  line: string,
  start: OracleStart,
  signal: AbortSignal,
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
  for (const name of new Set(line.match(/[A-Za-z_][\w.+-]*/g) ?? []))
    if (!SHELLS.has(name))
      await writeFile(
        join(root, 'bin', name),
        stub(log, name, variables, start.failing?.includes(name) ? 1 : 0),
        { mode: 0o755 },
      );
  // A nested zsh reads no startup file, as the line's own, so none can change its PATH.
  if (shell.name === 'zsh')
    await writeFile(
      join(root, 'bin', 'zsh'),
      `#!/bin/sh\nexec ${shell.path} -f "$@"\n`,
      { mode: 0o755 },
    );
  else await symlink(shell.path, join(root, 'bin', shell.name));
  await symlink('/bin/sh', join(root, 'bin', 'sh'));
  // env is the real one: @zukhruf/process starts each program through /usr/bin/env, which
  // NixOS's envfs resolves on the program's PATH, so a stub env would stand in for it.
  await symlink('/usr/bin/env', join(root, 'bin', 'env'));
  await output(
    shell.path,
    shell.name === 'zsh' ? ['-f', '-c', line] : ['-c', line],
    {
      PATH: join(root, 'bin'),
      HOME: join(root, 'home/me'),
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

// A Node script that appends one JSON line per start to `log` and exits with `status`.
function stub(
  log: string,
  name: string,
  variables: readonly string[],
  status: number,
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
process.exitCode = ${status};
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
  const args = command.args.map((word) => pattern(word));
  if (
    command.kind === 'program' &&
    basename(command.program.value) !== program.program
  )
    return false;
  if (!matches(args, program.args)) return false;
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
