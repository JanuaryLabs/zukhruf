import type { End } from './end.ts';
import { errors } from './errors.ts';

/**
 * A started process ended before what its caller waited for: its ready line
 * or message, or a message that next() waits for. The message names the
 * process, its end, the wait and its stderr tail, as the process wrote it but
 * without its final line end, never its arguments, because arguments can hold
 * prompts or secrets.
 */
export class ProcessEndedError extends Error {
  override readonly name = 'ProcessEndedError';
  static {
    errors.brand(this, 'ProcessEndedError');
  }
  readonly end: End;
  /** The stderr tail of the process. */
  readonly stderr: string;

  /** `before` says what the caller waited for, such as "it was ready". */
  constructor(process: string, end: End, stderr: string, before: string) {
    const how =
      end.signal === undefined ? `exit code ${end.exitCode}` : end.signal;
    // One line end, as the message of an ExecaError: a host that prints the
    // message ends the line itself.
    const text = stderr.replace(/\r?\n$/, '');
    super(
      `${process} ended (${how}) before ${before}${text === '' ? '' : `: ${text}`}`,
    );
    this.end = end;
    this.stderr = stderr;
  }
}
