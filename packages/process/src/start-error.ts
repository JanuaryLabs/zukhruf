import { errors } from './errors.ts';

/**
 * The process could not start. A family: only a leaf is thrown, and the leaf
 * says whether a person installs or fixes the program (ADR 0017). `cause` is
 * the error underneath, with its `code`. Neither the message nor the cause
 * holds the arguments or a value of `env`, because they can hold prompts or
 * secrets. Only a folder of its `PATH` can be there, to say where the search
 * looked.
 */
export abstract class StartError extends Error {
  abstract override readonly name:
    | 'ProgramNotFoundError'
    | 'ProgramNotExecutableError'
    | 'WorkingDirectoryError'
    | 'SpawnRefusedError';
  static {
    errors.brandFamily(this, 'StartError');
  }
}

/**
 * No file is there to run: at the path, or on the `PATH` of the environment. On
 * Windows, also when the interpreter that a script names is not there.
 */
export class ProgramNotFoundError extends StartError {
  override readonly name = 'ProgramNotFoundError';
  static {
    errors.brandOperational(this, 'ProgramNotFoundError');
  }
  /** The file of the command, as the caller gave it. */
  readonly file: string;

  /** `why` says where no file is, and what a person does about it. */
  constructor(
    process: string,
    file: string,
    why: string,
    options: { cause: unknown },
  ) {
    super(`${process} could not start: ${why}`, options);
    this.file = file;
  }
}

/**
 * This user may not run the path: it has no execute permission, it is not a
 * file, or a folder above it is closed, and then no file need be there. On
 * Windows, also when the interpreter that a script names is a script too, or
 * when the package does not read a form that the first line of a script has.
 */
export class ProgramNotExecutableError extends StartError {
  override readonly name = 'ProgramNotExecutableError';
  static {
    errors.brandOperational(this, 'ProgramNotExecutableError');
  }
  /**
   * The absolute path that this user may not run, that is a script too, or
   * whose first line has a form that the package does not read.
   */
  readonly path: string;

  /** `why` says what is wrong with the path, and what a person does about it. */
  constructor(
    process: string,
    path: string,
    why: string,
    options: { cause: unknown },
  ) {
    super(`${process} could not start: ${why}`, options);
    this.path = path;
  }
}

/**
 * The process cannot enter the `cwd` of its command. Not operational: the
 * calling program chooses the folder. A host that takes it from a person wraps
 * this in a marked class of its own.
 */
export class WorkingDirectoryError extends StartError {
  override readonly name = 'WorkingDirectoryError';
  static {
    errors.brand(this, 'WorkingDirectoryError');
  }
  /**
   * The absolute folder. When `process.cwd()` throws, because the folder of the
   * calling program is deleted and Node has not kept its path, no absolute one
   * is known: the `cwd` as the caller gave it, `.` for none.
   */
  readonly cwd: string;

  /** `why` says why the process cannot enter the folder. */
  constructor(
    process: string,
    cwd: string,
    why: string,
    options: { cause: unknown },
  ) {
    super(`${process} could not start: ${why}`, options);
    this.cwd = cwd;
  }
}

/**
 * The system refused the start: `E2BIG` for arguments past its limit,
 * `EAGAIN`, `ENOMEM`, `EMFILE`, a path that it cannot follow, a null byte
 * in the file, in an argument or in `env`, a name in `env` that is empty or holds
 * `=`, a path that holds `=` when no `nice` is on the `PATH` to start it, or, for
 * a program that `cmd.exe` runs on Windows, a line break in the file or in an
 * argument. The message names the place of the null byte, of the name and of the
 * line break.
 */
export class SpawnRefusedError extends StartError {
  override readonly name = 'SpawnRefusedError';
  static {
    errors.brand(this, 'SpawnRefusedError');
  }

  constructor(process: string, cause: Error) {
    super(`${process} could not start: ${cause.message}`, { cause });
  }
}
