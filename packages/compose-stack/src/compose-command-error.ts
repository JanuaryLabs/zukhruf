import { errors } from './errors.ts';

const TAIL_LINES = 20;

/** The arguments hold paths, the project and service names only: the variables go through an env file. */
export class ComposeCommandError extends Error {
  override readonly name = 'ComposeCommandError';
  static {
    errors.brand(this, 'ComposeCommandError');
  }
  readonly args: readonly string[];
  readonly exitCode: number;
  readonly stderr: string;

  constructor(args: readonly string[], exitCode: number, stderr: string) {
    const tail = stderr.trimEnd().split('\n').slice(-TAIL_LINES).join('\n');
    super(`docker ${args.join(' ')} exited with ${exitCode}:\n${tail}`);
    this.args = args;
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}
