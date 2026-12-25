import { constants } from 'node:fs';
import { access, open, stat } from 'node:fs/promises';
import type { constants as system } from 'node:os';
import { delimiter, extname, posix, resolve } from 'node:path';

import { whichCommand } from 'which-command';

import type { Environment } from './end.ts';
import { errorCode } from './error-code.ts';

/** No file is there. `why` says where, and what a person does about it. */
export interface Missing {
  readonly kind: 'missing';
  readonly why: string;
  readonly cause: unknown;
}

/** This user may not run `path`. `why` says what a person does about it. */
export interface NotExecutable {
  readonly kind: 'not-executable';
  readonly path: string;
  readonly why: string;
  readonly cause: unknown;
}

/** The system refused the search of the file, or the spawn. */
export interface Refused {
  readonly kind: 'refused';
  readonly cause: Error;
}

export type FileLookup =
  | { readonly kind: 'found'; readonly path: string }
  | Missing
  | NotExecutable
  | Refused;

/**
 * The refusal that Node.js gave as `cause`, without its `spawnargs`: Node puts
 * the arguments there when the error comes as an event of the child process,
 * and prints them for an uncaught error (ADR 0017).
 */
export function refused(cause: unknown): Refused {
  // `cause` is typed unknown, and the file system and execa give an Error.
  if (!Error.isError(cause)) throw cause;
  Reflect.deleteProperty(cause, 'spawnargs');
  return { kind: 'refused', cause };
}

/** The refusal of a value of the caller. `message` holds no value that can be a secret. */
export function refusedValue(message: string): Refused {
  return {
    kind: 'refused',
    cause: Object.assign(new TypeError(message), {
      code: 'ERR_INVALID_ARG_VALUE',
    }),
  };
}

/**
 * The refusal of a file, an argument or a variable that holds one of
 * `characters`, which `what` names. Node.js and execa refuse it too, but their
 * error quotes the value, which can be a secret, so this names only the place.
 * The file counts too: on Windows execa joins it and the arguments into one
 * string. The cause has the `code` of Node's error.
 */
export function refusedText(
  { file, args }: { readonly file: string; readonly args: readonly string[] },
  env: Readonly<Record<string, string>>,
  characters: readonly string[],
  what: string,
): Refused | undefined {
  const texts = [
    { place: 'file', text: file },
    ...args.map((text, index) => ({ place: `args[${index}]`, text })),
    ...Object.entries(env).map(([name, value]) => ({
      place: `env[${JSON.stringify(name)}]`,
      text: name + value,
    })),
  ];
  const held = texts.find(({ text }) =>
    characters.some((character) => text.includes(character)),
  );
  return held && refusedValue(`${held.place} holds ${what}`);
}

/** The codes of a path that the system cannot resolve. */
const UNRESOLVED = new Set<unknown>(['ELOOP', 'ENAMETOOLONG']);

/**
 * The absolute path that the process starts from: a name without a slash on
 * the `PATH` of `env`, any other name at its path from `cwd`. A relative
 * folder of the `PATH` is taken from `cwd` too, where the program runs, as
 * Node's spawn searches it from the cwd of the child. A failure that says
 * neither "no file" nor "not runnable", such as `ELOOP` of a path, is a
 * refusal; on the `PATH`, `ELOOP` and `ENAMETOOLONG` only once no entry has
 * the file, and only for a file whose folder can be entered.
 *
 * This predicts the start instead of trying it (ADR 0002). Under the keeper,
 * `sh` always starts, and a failed `exec` ends with 126 or 127, the codes that
 * a process can also give itself, so the trial cannot tell a missing file from
 * an exit. A file that goes away between this check and the start ends with
 * 127.
 */
export async function findFile(
  file: string,
  env: Environment,
  cwd: string,
): Promise<FileLookup> {
  try {
    if (file.includes('/')) return await look(resolve(cwd, file));
    const folders = (env['PATH'] ?? '')
      .split(delimiter)
      .filter((folder) => folder !== '');
    let notExecutable: NotExecutable | undefined;
    let unresolved: Refused | undefined;
    for (const folder of folders) {
      let found: FileLookup;
      try {
        found = await look(resolve(cwd, folder, file));
      } catch (error) {
        // Such an entry hides no program of the next ones, but it can be the
        // program itself, broken: "missing" would tell a person to install it (ADR 0017).
        if (!UNRESOLVED.has(errorCode(error))) throw error;
        found = refused(error);
      }
      if (found.kind === 'found') return found;
      if (found.kind === 'missing') continue;
      const failure = await failureOnPath(found, resolve(cwd, folder), file);
      if (failure?.kind === 'not-executable') notExecutable ??= failure;
      else unresolved ??= failure;
    }
    if (notExecutable !== undefined) return notExecutable;
    if (unresolved !== undefined) return unresolved;
    return notOnPath(file, folders);
  } catch (cause) {
    return refused(cause);
  }
}

/**
 * `failure` as the search of the `PATH` says it: a closed `folder` hides whether
 * `file` is in it, and one that the system cannot resolve holds no program.
 */
async function failureOnPath(
  failure: NotExecutable | Refused,
  folder: string,
  file: string,
): Promise<NotExecutable | Refused | undefined> {
  try {
    // The permission to enter the folder, which its files need.
    await access(folder, constants.X_OK);
    return failure;
  } catch (error) {
    const code = errorCode(error);
    if (UNRESOLVED.has(code)) return undefined;
    if (code !== 'EACCES') throw error;
    return {
      kind: 'not-executable',
      path: resolve(folder, file),
      why: `the folder ${folder} on the PATH is closed to this user, who cannot see whether ${file} is there. Let this user open the folder and the folders above it, or install ${file} in another folder of the PATH.`,
      cause: failure.cause,
    };
  }
}

async function look(path: string): Promise<FileLookup> {
  try {
    await access(path, constants.X_OK);
    const stats = await stat(path);
    if (stats.isFile()) return { kind: 'found', path };
    const what = stats.isDirectory()
      ? 'a folder'
      : 'a pipe, a socket or a device';
    return {
      kind: 'not-executable',
      path,
      why: `${path} is ${what}, not a program. Correct the path.`,
      cause: systemError('EACCES', `${path} is not a file`),
    };
  } catch (cause) {
    const code = errorCode(cause);
    if (code === 'ENOENT' || code === 'ENOTDIR')
      return {
        kind: 'missing',
        why: `there is no file ${path}. Install it, or correct the path.`,
        cause,
      };
    if (code === 'EACCES')
      return {
        kind: 'not-executable',
        path,
        why: `this user may not run ${path}. Make it executable (chmod +x), and let this user open its folders.`,
        cause,
      };
    throw cause;
  }
}

/** The `PATHEXT` for an environment that names none, or an empty one: the list of Go's os/exec. */
const DEFAULT_PATHEXT = ['.com', '.exe', '.bat', '.cmd'].join(delimiter);

/** A file with no shebang, such as an `.exe` or a `.cmd`. */
interface Program {
  readonly kind: 'program';
  readonly path: string;
}

/** A file whose first line names the program that runs it, a line that Windows does not read. */
interface Script {
  readonly kind: 'script';
  readonly path: string;
  /** The absolute path of the program that gets the script. */
  readonly interpreter: string;
  /** The arguments of the first line, which come before the script. */
  readonly flags: readonly string[];
}

/**
 * The search for what Windows starts, on the `PATH` and with the `PATHEXT` of
 * `env` alone, and with a path taken from `cwd`. The current folder is not
 * searched for a name, as on POSIX, though `cmd.exe` does.
 *
 * This predicts the start instead of trying it (ADR 0002): `cmd.exe` runs a
 * name that no file has, and ends with 1, a code that a program can also give.
 * Not proven on Windows: backlog #6161.
 */
export class WindowsSearch {
  readonly #env: Environment;
  readonly #cwd: string;

  constructor(env: Environment, cwd: string) {
    this.#env = env;
    this.#cwd = cwd;
  }

  /**
   * What starts for `file`. The interpreter of a script is found here and not by
   * execa, which falls back to the `PATH` and `PATHEXT` of this program (ADR
   * 0003), and gives a name that it cannot find to `cmd.exe`. An interpreter that
   * is a script too is refused, because execa would search for the next one.
   */
  async start(
    file: string,
  ): Promise<Program | Script | Missing | NotExecutable | Refused> {
    const program = await this.#find(file);
    if (program.kind === 'missing') return program;
    const { path } = program;
    try {
      const line = await shebang(path);
      if (line === undefined) return program;
      const command = commandOf(line);
      if (command.kind === 'unread') return unread(path, command.why);
      const script = await this.#script(path, command);
      if (script.kind === 'missing') return script;
      const { interpreter, flags } = script;
      if (flags.some((flag) => ENV_SYNTAX.test(flag)))
        return unread(path, HOLDS_ENV_SYNTAX);
      if ((await shebang(interpreter)) !== undefined)
        return {
          kind: 'not-executable',
          path: interpreter,
          why: `the first line of ${path} names ${interpreter} to run it, which is a script too. Name a program there.`,
          cause: systemError('ENOEXEC', `${interpreter} is a script`),
        };
      return script;
    } catch (cause) {
      return refused(cause);
    }
  }

  /**
   * The script at `path` with the program that `command` names. The longest name
   * is tried first, because its first word can be another program. A missing one
   * is named by its first word alone: a later word can be an argument, whose
   * value no message holds.
   */
  async #script(
    path: string,
    { words, longest }: InterpreterCommand,
  ): Promise<Script | Missing> {
    for (let count = longest; ; count -= 1) {
      const name = words.slice(0, count).join(' ');
      const found = await this.#find(name);
      if (found.kind === 'program')
        return {
          kind: 'script',
          path,
          interpreter: found.path,
          flags: words.slice(count),
        };
      if (count > 1) continue;
      const why =
        longest === 1
          ? `names ${name} to run it, and ${found.why}`
          : `names a program whose path begins with ${name} to run it, and there is no such program. Install it, or correct the path.`;
      return { ...found, why: `the first line of ${path} ${why}` };
    }
  }

  /** The path that `file` names, with an extension of the `PATHEXT`. */
  async #find(file: string): Promise<Program | Missing> {
    const cwd = this.#cwd;
    const extension = extname(file);
    const named = this.#variable('PATHEXT') ?? '';
    // Never undefined: whichCommand then reads the PATHEXT of this program (ADR 0003).
    const known = named === '' ? DEFAULT_PATHEXT : named;
    // A script starts also when its own extension is not in the PATHEXT.
    const pathExt =
      extension === '' ? known : [extension, known].join(delimiter);
    if (/[/\\:]/.test(file)) {
      const base = resolve(cwd, file);
      const path = await whichCommand(base, { cwd, pathExt });
      if (path !== undefined) return { kind: 'program', path };
      return {
        kind: 'missing',
        why: `there is no program ${base}. Install it, or correct the path.`,
        cause: systemError('ENOENT', `${base} is not there`),
      };
    }
    const folders = (this.#variable('PATH') ?? '')
      .split(delimiter)
      .map((folder) => folder.replace(/^"(.*)"$/, '$1'))
      .filter((folder) => folder !== '');
    for (const folder of folders) {
      const base = resolve(cwd, folder, file);
      const path = await whichCommand(base, { cwd, pathExt });
      if (path !== undefined) return { kind: 'program', path };
    }
    return notOnPath(file, folders);
  }

  /**
   * A variable of the environment, where `name`, in upper case, matches any
   * letter case: the first one in order, which Node.js gives the program.
   */
  #variable(name: string): string | undefined {
    const given = Object.keys(this.#env)
      .sort()
      .find((key) => key.toUpperCase() === name);
    return given === undefined ? undefined : this.#env[given];
  }
}

/** More than the 150 bytes that execa reads, so execa finds no shebang that this misses. */
const SHEBANG_BYTES = 256;

/**
 * The codes of a file that this user cannot read. The start says whether it
 * runs: an app of the Microsoft Store does.
 */
const UNREADABLE = new Set<unknown>(['EACCES', 'EPERM', 'EBUSY']);

/** The first line of the file at `path`, without its `#!`; undefined for a file with no shebang. */
async function shebang(path: string): Promise<string | undefined> {
  try {
    await using file = await open(path);
    const { buffer, bytesRead } = await file.read({
      buffer: Buffer.alloc(SHEBANG_BYTES),
      position: 0,
    });
    const text = buffer.toString('utf8', 0, bytesRead);
    const line = /^#!(.*)/.exec(text)?.[1]?.trim();
    return line === '' ? undefined : line;
  } catch (error) {
    if (!UNREADABLE.has(errorCode(error))) throw error;
    return undefined;
  }
}

/** The words of a first line. The first of them, at most `longest`, are the name of a program. */
interface InterpreterCommand {
  readonly kind: 'command';
  readonly words: readonly string[];
  readonly longest: number;
}

/** A first line that the package does not follow. `why` holds no word of the line. */
interface Unread {
  readonly kind: 'unread';
  readonly why: string;
}

/**
 * The quotes, escapes, variables and comments that `env -S` reads, and this
 * package does not. An argument that holds one is refused without `-S` too,
 * because its words are split here all the same.
 */
const ENV_SYNTAX = /["'\\$#]/;

const HOLDS_ENV_SYNTAX =
  'holds a quote, a backslash, a $ or a # in an argument, which a start on Windows does not read';

/**
 * Reads the first line of a script. Each space ends a word, as for `env -S`;
 * Linux itself gives all words after the first as one argument. The program
 * after `env`, with or without `-S`, is the next word. A POSIX path gives its
 * last part, because Windows has no such folder. Any other name can hold spaces,
 * as `C:\Program Files\nodejs\node.exe`, in double quotes or not.
 */
function commandOf(line: string): InterpreterCommand | Unread {
  if (line.includes('\0')) return { kind: 'unread', why: 'holds a null byte' };
  const envCall = /^(?:\S*\/)?env(?:\s+|$)(-S\s+)?/.exec(line);
  const words =
    line.slice(envCall?.[0].length ?? 0).match(/^"[^"]+"|\S+/g) ?? [];
  const [first = '', ...rest] = words;
  if (envCall?.[1] !== undefined && ENV_SYNTAX.test(first))
    return { kind: 'unread', why: HOLDS_ENV_SYNTAX };
  if (envCall !== null && /^-|=/.test(first))
    return {
      kind: 'unread',
      why: 'gives env an option or a variable, which a start on Windows does not read',
    };
  const name = first.startsWith('/')
    ? posix.basename(first)
    : first.replace(/^"(.*)"$/, '$1');
  if (/^\.{0,2}$/.test(name))
    return { kind: 'unread', why: 'names no program' };
  const mayHoldSpaces = envCall === null && !/^["/]/.test(first);
  return {
    kind: 'command',
    words: [name, ...rest],
    longest: mayHoldSpaces ? words.length : 1,
  };
}

/** The answer for a script whose first line the package does not follow: a person can correct it. */
function unread(path: string, why: string): NotExecutable {
  return {
    kind: 'not-executable',
    path,
    why: `the first line of ${path} ${why}. Name the program alone there, such as #!/usr/bin/env node, or start that program with the script as an argument.`,
    cause: systemError('ENOEXEC', `the first line of ${path} is not followed`),
  };
}

/** The answer for a name that no folder of the `PATH` has. */
function notOnPath(file: string, folders: readonly string[]): Missing {
  return {
    kind: 'missing',
    why:
      folders.length === 0
        ? `its environment has no PATH to find ${file} on. Give it a PATH, or the path of the file.`
        : `${file} is not on the PATH. Install it, or add its folder to the PATH.`,
    cause: systemError(
      'ENOENT',
      `${file} is not on the PATH of the environment`,
    ),
  };
}

/** The error that the system gives a start for the same fault. */
function systemError(code: keyof typeof system.errno, message: string): Error {
  return Object.assign(new Error(message), { code });
}
