import { randomBytes } from 'node:crypto';

import type { Clock } from '@zukhruf/async';
import type { CancelOptions, Environment } from '@zukhruf/docker';
import type { DockerOwner } from '@zukhruf/docker-reaper';
import { TemporaryFiles } from '@zukhruf/fs';

import { ComposeCli, VARIABLES_FILE } from './compose-cli.ts';
import { ComposeCommandError } from './compose-command-error.ts';
import { ComposeStackStartError } from './compose-stack-start-error.ts';
import {
  type ResolvedModel,
  buildModel,
  hasBuild,
  stackModel,
  withSubnet,
} from './model.ts';
import { failureMessage, readReports } from './service-reports.ts';
import { SharedBuild } from './shared-build.ts';
import { firstFreeSubnet } from './subnets.ts';
import { type ComposeVariables, composeVariables } from './variables.ts';

export interface ComposeStackOptions {
  /** Each service, network, volume and built image of a stack belongs to it, on its engine. It must live longer than each stack. */
  readonly owner: DockerOwner;
  /** Only `PATH` is read, to find the Docker CLI. */
  readonly environment: Environment;
  /** Runs the grace that a cancelled Compose command gets to end. */
  readonly clock: Clock;
  /** The start of each project's name, and the name in the tags of its built images. */
  readonly name: string;
  /** Absolute paths. */
  readonly files: readonly [string, ...string[]];
}

export interface StartSettings {
  /** What to start, with what it depends on. Default: each service. */
  readonly start?: readonly [string, ...string[]];
  /** The variables of the Compose files. No `.env` file is read, and no variable of this process but `PATH`. */
  readonly variables?: Readonly<Record<string, string>>;
}

export interface StartedComposeStack extends AsyncDisposable {
  /** Takes the stack down, with its volumes. */
  [Symbol.asyncDispose](): Promise<void>;
}

/** An app's own Compose files, which each `start()` runs as a throwaway stack. */
export class ComposeStack {
  readonly #owner: DockerOwner;
  /** What each call of the Docker CLI gets, beside the values of the variables. */
  readonly #environment: Environment;
  readonly #clock: Clock;
  readonly #name: string;
  readonly #files: readonly string[];
  readonly #temporary = new TemporaryFiles();
  readonly #build = new SharedBuild();
  /** Of this object alone, so another process that builds a changed tree does not move it (ADR 0007). */
  readonly #tag: string;

  constructor({ owner, environment, clock, name, files }: ComposeStackOptions) {
    this.#owner = owner;
    this.#environment = {
      PATH: environment['PATH'],
      ...owner.docker.cliEnvironment,
    };
    this.#clock = clock;
    this.#name = name;
    this.#files = files;
    this.#tag = `compose-stack:${name}-${randomBytes(4).toHex()}`;
  }

  async start(
    { start, variables = {} }: StartSettings,
    cancel: CancelOptions = {},
  ): Promise<StartedComposeStack> {
    const { signal } = cancel;
    const services: readonly string[] = start ?? [];
    const given = composeVariables(variables, this.#environment);
    const labels = await this.#owner.labels(cancel);
    await using made = new AsyncDisposableStack();
    const directory = made.use(
      await this.#temporary.directory('compose-stack-', {
        files: { [VARIABLES_FILE]: given.file },
      }),
    );
    const project = `${this.#name}-${randomBytes(4).toHex()}`;
    const cli = this.#cli(directory.path, project, given);
    const resolved: ResolvedModel = JSON.parse(
      await cli.run(
        { files: this.#files },
        ['config', '--format', 'json'],
        signal,
      ),
    );
    if (hasBuild(resolved))
      await this.#build.wait(
        (stop) => this.#buildImages(resolved, given, labels, stop),
        signal,
      );

    const stack = stackModel(resolved, { project, tag: this.#tag, labels });
    // Before the create, because one that fails or is cut leaves objects.
    made.defer(async () => {
      await cli.run({ model: JSON.stringify(stack) }, [
        'down',
        '--volumes',
        '--remove-orphans',
        '--timeout',
        '0',
      ]);
    });
    const model = await firstFreeSubnet(async (subnet) => {
      const onSubnet = JSON.stringify(withSubnet(stack, subnet));
      await cli.run({ model: onSubnet }, ['create', ...services], signal);
      return onSubnet;
    });
    try {
      await cli.run(
        { model },
        ['up', '--wait', '--no-build', ...services],
        signal,
      );
    } catch (error) {
      if (!(error instanceof ComposeCommandError)) throw error;
      const reports = await readReports(this.#owner.docker, project, cancel);
      const failed = reports.filter((report) => report.failed);
      if (failed.length === 0) throw error;
      throw new ComposeStackStartError(
        failureMessage(project, failed),
        reports.map(({ state }) => state),
        { cause: error },
      );
    }
    const owned = made.move();
    return { [Symbol.asyncDispose]: () => owned.disposeAsync() };
  }

  async #buildImages(
    resolved: ResolvedModel,
    variables: ComposeVariables,
    labels: Readonly<Record<string, string>>,
    signal: AbortSignal,
  ): Promise<void> {
    // Its own directory, because the start that began the build can end first.
    await using directory = await this.#temporary.directory('compose-stack-', {
      files: { [VARIABLES_FILE]: variables.file },
    });
    await this.#cli(directory.path, `${this.#name}-build`, variables).run(
      {
        model: JSON.stringify(buildModel(resolved, { tag: this.#tag, labels })),
      },
      ['build'],
      signal,
    );
  }

  #cli(
    directory: string,
    project: string,
    { environment }: ComposeVariables,
  ): ComposeCli {
    return new ComposeCli({
      environment,
      clock: this.#clock,
      directory,
      project,
    });
  }
}
