import type { End } from './end.ts';
import { errors } from './errors.ts';
import { TAIL } from './started-process.ts';

/**
 * A run ended with an end that its caller does not accept, as Go's
 * exec.ExitError and Python's CalledProcessError. The caller says what it
 * accepts and throws this for any other end (ADR 0002). The message names the
 * process, its end and its stderr tail, never its arguments, because
 * arguments can hold prompts or secrets. A run gives its stderr; a started
 * process whose stderr was not piped gives only its end, as Python's
 * CalledProcessError takes stderr only when it was captured.
 *
 * It is operational, so a host that prints its message prints the output of
 * the command: up to 16 KiB of stderr, as the command wrote it but without its
 * final line end. For a command whose stderr can hold a secret, give only the
 * end.
 */
export class ExitError extends Error {
  override readonly name = 'ExitError';
  static {
    errors.brandOperational(this, 'ExitError');
  }
  readonly end: End;
  /** The stderr tail of the run. */
  readonly stderr: string;

  constructor(process: string, ended: End & { readonly stderr?: string }) {
    const end: End =
      ended.signal === undefined
        ? { exitCode: ended.exitCode }
        : { signal: ended.signal };
    const how =
      end.signal === undefined ? `exit code ${end.exitCode}` : end.signal;
    const stderr = (ended.stderr ?? '').slice(-TAIL);
    // One line end, as the message of an ExecaError: a host that prints the
    // message ends the line itself.
    const text = stderr.replace(/\r?\n$/, '');
    super(`${process} ended (${how})${text === '' ? '' : `: ${text}`}`);
    this.end = end;
    this.stderr = stderr;
  }
}
