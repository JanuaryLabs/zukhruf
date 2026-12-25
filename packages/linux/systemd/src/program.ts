import { access } from 'node:fs/promises';

import type { Clock } from '@zukhruf/async';
import {
  Command,
  type Completed,
  type Environment,
  ExitError,
  StartError,
} from '@zukhruf/process';

import {
  PermissionDeniedError,
  type ProgramError,
  ProgramFailedError,
  SystemdUnavailableError,
  quotedText,
} from './errors.ts';

/** What the programs of systemd need. */
export interface SystemdOptions {
  /** Read here: PATH (finds the programs), XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS (find the user manager), SSH_AUTH_SOCK (for `--host`). For `systemd-analyze` also what it finds unit files with: SYSTEMD_UNIT_PATH, HOME, XDG_CONFIG_HOME, XDG_CONFIG_DIRS, XDG_DATA_HOME and XDG_DATA_DIRS. Production gives `process.env`. */
  env: Environment;
  /** The clock of the child processes, of the atomic writes of files, and of the waits between two looks: at the lock of a manager, at its state while it starts, at its job queue, and at the job of `Busctl.scope()`. Production gives `globalThis`. */
  clock: Clock;
}

export interface CancelOptions {
  /** Ends the wait, not the work of systemd. The call then rejects with `signal.reason`. */
  signal?: AbortSignal;
}

/** The options with which a program asks nobody for a password and starts no pager. */
export const UNATTENDED = ['--no-ask-password', '--no-pager'] as const;

/** The exit code cannot tell: a refusal is 4 or 1, by the verb and by polkit. systemd writes this text itself, whatever the manager said (bus-error.c, bus-polkit.c). */
const ACCESS_DENIED = ': Access denied';

/** What `bus_log_connect_full()` of systemd writes for EACCES and EPERM: with no transport, which systemd calls `local`, always the second text, with a hint after it. Over `--machine=` the line can come from the program that makes the way, and a line of the first program follows it. Without its beginning, each of the two texts can also come from a job. */
const REFUSED_CONNECTION =
  /^Failed to connect to \S+ scope bus via \S+ transport: (?:Permission denied|Operation not permitted)/m;

/** Runs a program of systemd that asks a manager, and gives its stdout. A refusal is a PermissionDeniedError. */
export async function runSystemdProgram(
  program: ProgramError['program'],
  args: readonly string[],
  systemd: SystemdOptions,
  options?: CancelOptions,
): Promise<string> {
  return managerAnswer(
    completeSystemdProgram(program, args, systemd, {}, options),
  );
}

/** The stdout of a program that asks a manager. A refusal of the manager, or of the connection to it, is a PermissionDeniedError. */
export async function managerAnswer(
  run: ReturnType<typeof completeSystemdProgram>,
): Promise<string> {
  try {
    const { stdout } = await run;
    return stdout;
  } catch (error) {
    if (
      error instanceof ProgramFailedError &&
      (error.stderr.includes(ACCESS_DENIED) ||
        REFUSED_CONNECTION.test(error.stderr))
    )
      throw new PermissionDeniedError(error);
    throw error;
  }
}

/**
 * Runs a program of systemd and gives what it printed. Each code that is not 0
 * is a ProgramFailedError. A program that asks no manager runs through this: a
 * text of the caller can come back on its stderr, and is no refusal. `variables`
 * are what one call sets itself, and win over those of `env`.
 */
export async function completeSystemdProgram(
  program: ProgramError['program'],
  args: readonly string[],
  { env, clock }: SystemdOptions,
  variables: Environment,
  options?: CancelOptions,
): Promise<Pick<Completed, 'stdout' | 'stderr'>> {
  const command = new Command(program, args, {
    env: {
      PATH: env['PATH'],
      XDG_RUNTIME_DIR: env['XDG_RUNTIME_DIR'],
      DBUS_SESSION_BUS_ADDRESS: env['DBUS_SESSION_BUS_ADDRESS'],
      SSH_AUTH_SOCK: env['SSH_AUTH_SOCK'],
      LC_ALL: 'C',
      ...(program === 'systemd-analyze' ? unitPathVariables(env) : {}),
      ...variables,
    },
    clock,
  });
  let run: Completed;
  try {
    run = await command.run(options);
  } catch (error) {
    if (error instanceof StartError && isMissingFile(error.cause))
      throw new SystemdUnavailableError(program, error);
    throw error;
  }
  // The message of an ExitError has the stderr that it gets.
  if (run.exitCode === undefined)
    throw new ExitError(
      program,
      quotedText({ program, args }) === undefined
        ? run
        : { signal: run.signal },
    );
  const { exitCode, stdout, stderr } = run;
  if (exitCode === 0) return { stdout, stderr };
  throw new ProgramFailedError({ program, args, exitCode, stdout, stderr });
}

/** What path-lookup.c and sd-path.c of systemd read, beside XDG_RUNTIME_DIR, to find unit files. `systemctl` asks a manager, which has an environment of its own. */
function unitPathVariables(env: Environment): Environment {
  return {
    SYSTEMD_UNIT_PATH: env['SYSTEMD_UNIT_PATH'],
    HOME: env['HOME'],
    XDG_CONFIG_HOME: env['XDG_CONFIG_HOME'],
    XDG_CONFIG_DIRS: env['XDG_CONFIG_DIRS'],
    XDG_DATA_HOME: env['XDG_DATA_HOME'],
    XDG_DATA_DIRS: env['XDG_DATA_DIRS'],
  };
}

/** Whether systemd booted the machine of this process, by the folder that `sd_booted()` of sd-daemon.c looks for. Each failure is a no: `install_client_side()` of systemctl takes `sd_booted() <= 0` as not booted. */
export async function isBooted(): Promise<boolean> {
  try {
    await access('/run/systemd/system/');
    return true;
  } catch {
    return false;
  }
}

function isMissingFile(cause: unknown): boolean {
  return Error.isError(cause) && 'code' in cause && cause.code === 'ENOENT';
}
