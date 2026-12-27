import { randomBytes } from 'node:crypto';
import { isAbsolute } from 'node:path';

import type { Compose } from '@json-types/compose';

import { type Clock, Latch } from '@zukhruf/async';
import type { CancelOptions, Environment } from '@zukhruf/docker';
import type { DockerOwner } from '@zukhruf/docker-reaper';
import { TemporaryFiles } from '@zukhruf/fs';

import { ComposeCli, VARIABLES_FILE } from './compose-cli.ts';
import { ComposeCommandError } from './compose-command-error.ts';
import {
  ComposeStackStartError,
  startFailure,
} from './compose-stack-start-error.ts';
import {
  INGRESS,
  INGRESS_PORT,
  OUTSIDE_NETWORK,
  withIngress,
} from './ingress.ts';
import { findContainers, join } from './joined-containers.ts';
import {
  keptModel,
  removeReplacedImages,
  servicesToKeep,
} from './kept-images.ts';
import {
  type ResolvedModel,
  STACK_NETWORK,
  buildModel,
  hasBuild,
  isResolvedModel,
  publishedPorts,
  stackModel,
  withSubnet,
  withoutAbsentDependencies,
} from './model.ts';
import { writeOutput } from './service-output.ts';
import { failureMessage, readReports } from './service-reports.ts';
import { SharedBuild } from './shared-build.ts';
import { stackFetch } from './stack-fetch.ts';
import { refuseTakenNames } from './stack-names.ts';
import { stopService } from './stop-service.ts';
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
  /** Where the disposal writes `<service>.log` of each service. An absolute path, one for each start. */
  readonly logDirectory: string;
  /** What to start, with what it depends on. Default: each service. */
  readonly start?: readonly [string, ...string[]];
  /** The variables of the Compose files. No `.env` file is read, and no variable of this process but `PATH`. */
  readonly variables?: Readonly<Record<string, string>>;
  /** The name in the stack → the id of a container outside it. The stack never starts, stops or removes it. */
  readonly containers?: Readonly<Record<string, string>>;
}

export interface StartedComposeStack extends AsyncDisposable {
  /** The platform's `fetch`, for the ports that the Compose files publish: `http://<service>:<container port>`. Another URL rejects with a `TypeError`. */
  readonly fetch: typeof globalThis.fetch;
  /** For a client that takes an HTTP proxy, such as a browser. It refuses with 403 what the Compose files do not publish. */
  readonly proxy: URL;
  /**
   * Sends the stop signal of the service, waits for its end and gives the exit
   * code. The engine kills a service that does not end in its
   * `stop_grace_period`, which gives 137. A service with more than one
   * container gives 0 only when each ended with 0, else the first other code.
   * A name that the stack did not start rejects with a `TypeError`. An abort
   * ends the wait, and the engine goes on with the stop.
   */
  stop(service: string, cancel?: CancelOptions): Promise<number>;
  /** Ends each open response, stops each service and writes its output to `logDirectory`, takes each joined container off the network, and takes the stack down with its volumes. Rejects when a log cannot be written, after the stack is down. */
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
    settings: StartSettings,
    cancel: CancelOptions = {},
  ): Promise<StartedComposeStack> {
    try {
      return await this.#start(settings, cancel);
    } catch (error) {
      throw startFailure(error);
    }
  }

  async #start(
    { logDirectory, start, variables = {}, containers = {} }: StartSettings,
    cancel: CancelOptions,
  ): Promise<StartedComposeStack> {
    if (!isAbsolute(logDirectory))
      throw new TypeError(
        `\`logDirectory\` is ${JSON.stringify(logDirectory)}, but it must be an absolute path.`,
      );
    const { signal } = cancel;
    const services = start === undefined ? [] : [...start, INGRESS];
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
    const config: unknown = JSON.parse(
      await cli.run(
        { files: this.#files },
        ['config', '--format', 'json'],
        signal,
      ),
    );
    if (!isResolvedModel(config))
      throw new Error(
        '`docker compose config` gave a model with no `services`.',
      );
    const resolved = withoutAbsentDependencies(config);
    refuseTakenNames(Object.keys(resolved.services), Object.keys(containers));
    const { docker } = this.#owner;
    const outsiders = await findContainers(docker, containers, cancel);
    if (hasBuild(resolved))
      await this.#build.wait(
        (stop) => this.#buildImages(resolved, given, labels, stop),
        signal,
      );

    const published = publishedPorts(resolved);
    const stack = withIngress(
      stackModel(resolved, { project, tag: this.#tag, labels }),
      { published, labels },
    );
    await docker.networks.createOrGet({ Name: OUTSIDE_NETWORK }, cancel);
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
    const joined = made.use(new AsyncDisposableStack());
    // While the joined containers are there, or a service could log that one went.
    made.defer(() => writeOutput(docker, project, logDirectory));
    if (outsiders.length > 0) {
      const name = `${project}_${STACK_NETWORK}`;
      const network = await docker.networks.find(name, cancel);
      if (network === undefined)
        throw new Error(`docker compose create made no network ${name}.`);
      for (const outsider of outsiders)
        joined.use(await join(network, outsider));
    }
    try {
      await cli.run(
        { model },
        ['up', '--wait', '--no-build', ...services],
        signal,
      );
    } catch (error) {
      if (!(error instanceof ComposeCommandError)) throw error;
      const reports = await readReports(docker, project, cancel);
      const failed = reports.filter((report) => report.failed);
      if (failed.length === 0) throw error;
      throw new ComposeStackStartError(
        failureMessage(project, failed),
        // The ingress is no service of the files, so only its failure says something.
        reports
          .filter(({ state, failed }) => failed || state.name !== INGRESS)
          .map(({ state }) => state),
        { cause: error },
      );
    }
    const address = await cli.run(
      { model },
      ['port', INGRESS, String(INGRESS_PORT)],
      signal,
    );
    const proxy = new URL(`http://${address.trim()}`);
    const ended = new AbortController();
    const { fetch } = made.use(stackFetch(proxy, published, ended.signal));
    made.defer(() => ended.abort(new TypeError('The stack is down.')));
    const owned = made.move();
    const gone = new Latch();
    return {
      fetch,
      proxy,
      stop: (service, { signal: given = ended.signal } = {}) =>
        stopService(docker, project, service, {
          signal: AbortSignal.any([ended.signal, given]),
        }),
      async [Symbol.asyncDispose]() {
        // A second call waits too, which an AsyncDisposableStack does not do. The first one has the error.
        if (owned.disposed) return gone.wait();
        try {
          await owned.disposeAsync();
        } finally {
          gone.open();
        }
      },
    };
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
    const cli = this.#cli(directory.path, `${this.#name}-build`, variables);
    const build = async (model: Compose, services: readonly string[] = []) => {
      await cli.run(
        { model: JSON.stringify(model) },
        ['build', ...services],
        signal,
      );
    };
    await build(buildModel(resolved, { tag: this.#tag, labels }));
    const { docker } = this.#owner;
    const toKeep = await servicesToKeep(docker, resolved, {
      name: this.#name,
      tag: this.#tag,
      signal,
    });
    // With no service named, Compose builds each one.
    if (toKeep.length === 0) return;
    try {
      await build(keptModel(resolved, this.#name), toKeep);
    } catch (error) {
      if (!(error instanceof ComposeCommandError)) throw error;
      return;
    }
    await removeReplacedImages(docker, { signal });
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
