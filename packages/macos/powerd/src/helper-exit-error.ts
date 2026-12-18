import type { End } from '@zukhruf/process';

/**
 * The helper ended while the monitor needed it: before its first state, or
 * later. Its next step is to start a new monitor, or to go on without one.
 */
export class HelperExitError extends Error {
  override readonly name = 'HelperExitError';
  readonly end: End;
  /** The last lines of the helper's stderr. */
  readonly stderr: string;

  constructor(end: End, stderr: string, options?: ErrorOptions) {
    const how =
      end.signal === undefined ? `exit code ${end.exitCode}` : end.signal;
    super(
      `zukhruf-power-events ended (${how})${stderr === '' ? '' : `: ${stderr.trim()}`}`,
      options,
    );
    this.end = end;
    this.stderr = stderr;
  }
}
