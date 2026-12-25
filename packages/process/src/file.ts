import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import type { constants as system } from 'node:os';
import { delimiter, extname, resolve } from 'node:path';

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
  if (held === undefined) return undefined;
  return {
    kind: 'refused',
    cause: Object.assign(new TypeError(`${held.place} holds ${what}`), {
      code: 'ERR_INVALID_ARG_VALUE',
    }),
  };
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

/**
 * The file that Windows starts for `file`, with an extension of its `PATHEXT`:
 * a name on the `PATH` of `env`, a path from `cwd`. The current folder is not
 * searched for a name, as on POSIX, though `cmd.exe` does.
 *
 * This predicts the start instead of trying it (ADR 0002): `cmd.exe` runs a
 * name that no file has, and ends with 1, a code that a program can also give.
 * Not proven on Windows: backlog #6161.
 */
export async function findOnWindows(
  file: string,
  env: Environment,
  cwd: string,
): Promise<FileLookup> {
  const extension = extname(file);
  const named = variable(env, 'PATHEXT') ?? '';
  // Never undefined: whichCommand then reads the PATHEXT of this program (ADR 0003).
  const known = named === '' ? DEFAULT_PATHEXT : named;
  // execa also starts a file whose own extension is not in the PATHEXT, such as
  // a script with a shebang.
  const pathExt = extension === '' ? known : [extension, known].join(delimiter);
  if (/[/\\:]/.test(file)) {
    const base = resolve(cwd, file);
    const path = await whichCommand(base, { cwd, pathExt });
    if (path !== undefined) return { kind: 'found', path };
    return {
      kind: 'missing',
      why: `there is no program ${base}. Install it, or correct the path.`,
      cause: systemError('ENOENT', `${base} is not there`),
    };
  }
  const folders = (variable(env, 'PATH') ?? '')
    .split(delimiter)
    .map((folder) => folder.replace(/^"(.*)"$/, '$1'))
    .filter((folder) => folder !== '');
  for (const folder of folders) {
    const base = resolve(cwd, folder, file);
    const path = await whichCommand(base, { cwd, pathExt });
    if (path !== undefined) return { kind: 'found', path };
  }
  return notOnPath(file, folders);
}

/**
 * A variable of `env` on Windows, where `name`, in upper case, matches any
 * letter case: the first one in order, which Node.js gives the program.
 */
function variable(env: Environment, name: string): string | undefined {
  const given = Object.keys(env)
    .sort()
    .find((key) => key.toUpperCase() === name);
  return given === undefined ? undefined : env[given];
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
