import { join } from 'node:path';

import type { Clock } from '@zukhruf/async';
import { Command, type Environment, ExitError } from '@zukhruf/process';

import { ComposeCommandError } from './compose-command-error.ts';

/** The file in the directory of a `ComposeCli` that names the variables. */
export const VARIABLES_FILE = 'variables.env';

/** What a call reads: the files of the app, or a model, which goes over stdin and so is never on the disk. */
export type ComposeSource =
  { readonly files: readonly string[] } | { readonly model: string };

export interface ComposeCliOptions {
  /** The whole environment of the CLI, so it holds the PATH that finds `docker`. */
  readonly environment: Environment;
  readonly clock: Clock;
  /** Holds `VARIABLES_FILE`, and is where the CLI runs, so it reads no `.env`. */
  readonly directory: string;
  readonly project: string;
}

/** `docker compose` for one project, with only the variables of its env file. */
export class ComposeCli {
  readonly #environment: Environment;
  readonly #clock: Clock;
  readonly #directory: string;
  readonly #project: string;

  constructor({ environment, clock, directory, project }: ComposeCliOptions) {
    this.#environment = environment;
    this.#clock = clock;
    this.#directory = directory;
    this.#project = project;
  }

  /** Gives stdout. */
  async run(
    source: ComposeSource,
    command: readonly string[],
    signal?: AbortSignal,
  ): Promise<string> {
    const files = 'model' in source ? ['-'] : source.files;
    const args = [
      'compose',
      '-p',
      this.#project,
      '--env-file',
      join(this.#directory, VARIABLES_FILE),
      ...files.flatMap((file) => ['-f', file]),
      ...command,
    ];
    const name = 'docker compose';
    const completed = await new Command('docker', args, {
      env: this.#environment,
      clock: this.#clock,
      cwd: this.#directory,
      name,
    }).run({
      ...('model' in source && { input: source.model }),
      ...(signal !== undefined && { signal }),
    });
    if (completed.exitCode === 0) return completed.stdout;
    if (completed.exitCode === undefined) throw new ExitError(name, completed);
    throw new ComposeCommandError(args, completed.exitCode, completed.stderr);
  }
}
