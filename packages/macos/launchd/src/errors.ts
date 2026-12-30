import { ErrorScope } from '@zukhruf/errors';

const errors = new ErrorScope('@zukhruf/launchd');

/** Each error of the package. A family of `@zukhruf/errors`: never thrown itself. */
export abstract class LaunchdError extends Error {
  abstract override readonly name:
    | LaunchctlError['name']
    | 'PermissionDeniedError'
    | 'LaunchdUnavailableError';
  static {
    errors.brandFamily(this, 'LaunchdError');
  }
}

/** launchctl exited with a code that is not 0. A family of `@zukhruf/errors` too. */
export abstract class LaunchctlError extends LaunchdError {
  abstract override readonly name:
    'LaunchctlFailedError' | 'ServiceNotFoundError';
  static {
    errors.brandFamily(this, 'LaunchctlError');
  }
  /** The arguments after /bin/launchctl, such as ['kickstart', '-p', 'gui/501/com.example.sync']. */
  readonly args: readonly string[];
  /** `launchctl error <code>` decodes it. */
  readonly exitCode: number;
  readonly stderr: string;

  constructor(args: readonly string[], exitCode: number, stderr: string) {
    super(`launchctl ${args.join(' ')} exited ${exitCode}: ${stderr.trim()}`);
    this.args = args;
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

/** launchctl exited with a code that has no class of its own. */
export class LaunchctlFailedError extends LaunchctlError {
  override readonly name = 'LaunchctlFailedError';
  static {
    errors.brand(this, 'LaunchctlFailedError');
  }
}

/** launchctl exited 113 (Could not find specified service) for kickstart or kill. */
export class ServiceNotFoundError extends LaunchctlError {
  override readonly name = 'ServiceNotFoundError';
  static {
    errors.brand(this, 'ServiceNotFoundError');
  }
  readonly target: string;

  constructor(
    args: readonly string[],
    exitCode: number,
    stderr: string,
    target: string,
  ) {
    super(args, exitCode, stderr);
    this.target = target;
  }
}

/** EACCES or EPERM on the job file, or launchctl exit code 1. `cause` is the error of Node.js or the LaunchctlFailedError. */
export class PermissionDeniedError extends LaunchdError {
  override readonly name = 'PermissionDeniedError';
  static {
    errors.brand(this, 'PermissionDeniedError');
  }

  constructor(cause: Error) {
    super(cause.message, { cause });
  }
}

/** There is no /bin/launchctl: this system is not macOS. `cause` is the ProgramNotFoundError of @zukhruf/process, whose own cause is the error of Node.js. */
export class LaunchdUnavailableError extends LaunchdError {
  override readonly name = 'LaunchdUnavailableError';
  static {
    errors.brandOperational(this, 'LaunchdUnavailableError');
  }

  constructor(cause: Error) {
    super('launchd is not available: this system is not macOS', { cause });
  }
}
