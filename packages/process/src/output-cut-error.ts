import { errors } from './errors.ts';

/**
 * A stop cut a 'stream' output or a piped stdout, because this program held too
 * much of it that its reader had not taken (ADR 0016). The stream gives it when
 * its reader has taken the bytes held, all but an unfinished frame, and lines()
 * after the whole lines held. The output is not in it, because output can hold
 * secrets.
 */
export class OutputCutError extends Error {
  override readonly name = 'OutputCutError';
  static {
    errors.brandOperational(this, 'OutputCutError');
  }
  readonly stream: 'stdout' | 'stderr';
  /**
   * The limit, give or take a chunk, on the bytes of one output that this
   * program holds and that its reader has not taken: for a piped stdout from the
   * exit of the program on, for a 'stream' once a stop has ended the group.
   */
  readonly limit: number;

  constructor(process: string, stream: 'stdout' | 'stderr', limit: number) {
    super(
      `The ${stream} of ${process} was cut after a stop: this program held ${limit / 1024 / 1024} MiB of it that its reader had not taken`,
    );
    this.stream = stream;
    this.limit = limit;
  }
}
