import { errors } from './errors.ts';

/**
 * A stop cut a 'stream' output, because its reader left too much of it unread
 * while a process outside the group wrote on (ADR 0016). The stream gives it
 * when its reader has taken the bytes held, all but an unfinished frame. The
 * output is not in it, because output can hold secrets.
 */
export class OutputCutError extends Error {
  override readonly name = 'OutputCutError';
  static {
    errors.brandOperational(this, 'OutputCutError');
  }
  readonly stream: 'stdout' | 'stderr';
  /** The bytes that a stop holds for the reader of one stream. */
  readonly limit: number;

  constructor(process: string, stream: 'stdout' | 'stderr', limit: number) {
    super(
      `The ${stream} of ${process} was cut after a stop: a process outside its group wrote on, and its reader had left ${limit / 1024 / 1024} MiB unread`,
    );
    this.stream = stream;
    this.limit = limit;
  }
}
