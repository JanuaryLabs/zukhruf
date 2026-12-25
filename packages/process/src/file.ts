import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import type { constants as system } from 'node:os';
import { delimiter, resolve } from 'node:path';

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

export type FileLookup =
  { readonly kind: 'found'; readonly path: string } | Missing | NotExecutable;

/**
 * The absolute path that the process starts from: a name without a slash on
 * the `PATH` of `env`, any other name at its path from `cwd`. A relative
 * folder of the `PATH` is taken from `cwd` too, where the program runs, as
 * Node's spawn searches it from the cwd of the child. A failure that says
 * neither "no file" nor "not runnable", such as `ELOOP`, is thrown.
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
  if (file.includes('/')) return look(resolve(cwd, file));
  const folders = (env['PATH'] ?? '')
    .split(delimiter)
    .filter((folder) => folder !== '');
  let refused: NotExecutable | undefined;
  for (const folder of folders) {
    const found = await look(resolve(cwd, folder, file));
    if (found.kind === 'found') return found;
    if (found.kind === 'not-executable') refused ??= found;
  }
  if (refused !== undefined) return refused;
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

/** The error that the system gives a start for the same fault. */
function systemError(code: keyof typeof system.errno, message: string): Error {
  return Object.assign(new Error(message), { code });
}
