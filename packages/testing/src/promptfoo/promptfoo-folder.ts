import { readFile } from 'node:fs/promises';
import { findPackageJSON } from 'node:module';
import { dirname, join } from 'node:path';

import type { EvaluateSummaryV3 } from 'promptfoo';

import { type TemporaryDirectory, TemporaryFiles } from '@zukhruf/fs';
import {
  Command,
  type Completed,
  type Environment,
  ExitError,
} from '@zukhruf/process';

export interface PromptfooFolderOptions {
  /** The files to write into the folder: a relative path, with `/` between its folders, to its content. */
  readonly files: Readonly<Record<string, string>>;
  /**
   * The environment of the test process, such as `process.env`. Of it, only
   * `NODE_OPTIONS` reaches each run: it carries the instrumentation of the
   * test run, such as a loader that `--import` names, into promptfoo.
   */
  readonly environment: Environment;
  /** Added to the environment of each run, after its own values, so a value here replaces one of them. */
  readonly env?: Readonly<Record<string, string>>;
  /** The flags of node before the promptfoo bin, such as `['--import', './preload.mjs']`. */
  readonly nodeFlags?: readonly string[];
}

/** The path of the promptfoo command, from the text of the package's manifest. */
function commandPath(manifest: string): string {
  const parsed: unknown = JSON.parse(manifest);
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('bin' in parsed) ||
    typeof parsed.bin !== 'object' ||
    parsed.bin === null ||
    !('promptfoo' in parsed.bin) ||
    typeof parsed.bin.promptfoo !== 'string'
  )
    throw new Error('the manifest of promptfoo names no promptfoo command');
  return parsed.bin.promptfoo;
}

function isSummary(summary: unknown): summary is EvaluateSummaryV3 {
  return (
    typeof summary === 'object' &&
    summary !== null &&
    'version' in summary &&
    summary.version === 3 &&
    'results' in summary &&
    Array.isArray(summary.results)
  );
}

/**
 * A temporary folder in which a test runs the promptfoo CLI of its own
 * install, one command after another, as Go's testscript runs commands in
 * $WORK. Each run has a minimal environment: the NODE_OPTIONS of the test
 * process, the folder as HOME, a promptfoo config directory in the folder,
 * promptfoo's telemetry, update check and sharing off, a pass rate threshold
 * of 0, then the caller's env. Thus no run reaches the user's ~/.promptfoo or
 * an API key of the test process, but the instrumentation of the test run,
 * such as a loader that NODE_OPTIONS imports, reaches the code that promptfoo
 * runs, as Go's testscript passes GOCOVERDIR to its commands.
 */
export class PromptfooFolder implements AsyncDisposable {
  readonly #directory: TemporaryDirectory;
  readonly #nodeOptions: Readonly<Record<string, string>>;
  readonly #env: Readonly<Record<string, string>>;
  readonly #nodeFlags: readonly string[];

  private constructor(
    directory: TemporaryDirectory,
    { environment, env = {}, nodeFlags = [] }: PromptfooFolderOptions,
  ) {
    this.#directory = directory;
    const nodeOptions = environment['NODE_OPTIONS'];
    this.#nodeOptions =
      nodeOptions === undefined ? {} : { NODE_OPTIONS: nodeOptions };
    this.#env = env;
    this.#nodeFlags = nodeFlags;
  }

  static async create(
    options: PromptfooFolderOptions,
  ): Promise<PromptfooFolder> {
    return new PromptfooFolder(
      await new TemporaryFiles().directory('promptfoo-', {
        files: options.files,
      }),
      options,
    );
  }

  /** Runs `promptfoo <args>` in the folder; an exit code other than 0 is an ExitError. */
  async run(
    args: readonly string[],
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<Completed> {
    const manifest = findPackageJSON('promptfoo', import.meta.url);
    if (manifest === undefined) throw new Error('promptfoo is not installed');
    const bin = commandPath(await readFile(manifest, 'utf8'));
    const folder = this.#directory.path;
    const completed = await new Command(
      process.execPath,
      [...this.#nodeFlags, join(dirname(manifest), bin), ...args],
      {
        cwd: folder,
        clock: globalThis,
        name: 'promptfoo',
        env: {
          ...this.#nodeOptions,
          HOME: folder,
          PROMPTFOO_CONFIG_DIR: join(folder, '.promptfoo'),
          PROMPTFOO_DISABLE_TELEMETRY: '1',
          PROMPTFOO_DISABLE_UPDATE: '1',
          PROMPTFOO_DISABLE_SHARING: 'true',
          PROMPTFOO_PASS_RATE_THRESHOLD: '0',
          ...this.#env,
        },
      },
    ).run(options);
    if (completed.exitCode !== 0) throw new ExitError('promptfoo', completed);
    return completed;
  }

  /** Runs `promptfoo eval` of promptfooconfig.ts with no cache and the caller's args, and gives the results of its output file. */
  async eval(
    args: readonly string[] = [],
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<EvaluateSummaryV3> {
    await this.run(
      [
        'eval',
        '-c',
        'promptfooconfig.ts',
        '--no-cache',
        '--no-table',
        '--no-progress-bar',
        '-o',
        'out.json',
        ...args,
      ],
      options,
    );
    const output: unknown = JSON.parse(await this.read('out.json'));
    if (
      typeof output !== 'object' ||
      output === null ||
      !('results' in output) ||
      !isSummary(output.results)
    )
      throw new Error('promptfoo wrote no summary of version 3 to out.json');
    return output.results;
  }

  /** The content of a file of the folder, as UTF-8. */
  read(file: string): Promise<string> {
    return readFile(join(this.#directory.path, file), 'utf8');
  }

  /** Removes the folder. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.#directory.cleanup();
  }
}
