import { hash } from 'node:crypto';

import type { Clock } from '@zukhruf/async';
import {
  type Container,
  type ContainerCreateRequest,
  ContainerNotFoundError,
  ContainerRunningError,
  type Docker,
  DockerEngineError,
  NameConflictError,
} from '@zukhruf/docker';
import {
  type DockerLease,
  DockerLeases,
  NameTakenError,
} from '@zukhruf/docker-lease';

import { discard } from './create-container.ts';
import { KEEPER_NAME, KEEPER_SCRIPT, SHARED_NAME } from './keeper-script.ts';
import {
  KEEPER_LABEL,
  OWNER_LABEL,
  REQUEST_LABEL,
  SHARED_LABEL,
} from './labels.ts';
import { ContainerUse, type SharedContainer } from './shared-container.ts';
import { startProgram } from './start-program.ts';

/** Changes only when two versions of the package could remove each other's container (ADR 0003). */
const PROTOCOL = 1;

const PATH = '/keeper.sh';

export interface ReuseOptions {
  docker: Docker;
  images: { lease: string; reaper: string };
  /** The labels of the caller, without the one of the owner. */
  labels: Readonly<Record<string, string>>;
  /** The id of the lease of the owner. */
  owner: string;
  /** The path of the socket that the reaper of the owner reaches the engine through. */
  source: string;
  /** The clock of the owner. */
  clock: Clock;
}

/** `ended` aborts when the owner ends. */
export async function reuseContainer(
  options: ReuseOptions,
  body: ContainerCreateRequest,
  ended: AbortSignal,
  cancel: AbortSignal,
): Promise<SharedContainer> {
  const { docker, images, labels, owner } = options;
  const request = hash('sha256', JSON.stringify([PROTOCOL, body], sortKeys));
  // Before the look for the keeper, which gives up its name before it looks for
  // leases. So one of the two always sees the other.
  const lease = await new DockerLeases({
    docker,
    image: images.lease,
    labels: { ...labels, [OWNER_LABEL]: owner, [REQUEST_LABEL]: request },
  }).hold({ signal: cancel });
  try {
    const sharing = new Sharing(
      options,
      request,
      lease,
      AbortSignal.any([cancel, lease.signal]),
    );
    for (;;) {
      try {
        const keeper = await sharing.keeper();
        if (keeper === undefined) continue;
        const container = await sharing.container(body, keeper);
        if (container === undefined) continue;
        return new ContainerUse(container, keeper, lease, ended, options.clock);
      } catch (error) {
        // The keeper or the container went between two steps, or one that had
        // ended runs again.
        if (
          !(error instanceof ContainerNotFoundError) &&
          !(error instanceof ContainerRunningError)
        )
          throw error;
      }
    }
  } catch (error) {
    lease.abandon();
    throw error;
  }
}

/** A replacer of JSON.stringify() that gives each object the same order of keys. */
function sortKeys(_key: string, value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return value;
  return Object.fromEntries(
    Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : 1)),
  );
}

/** The steps of one user. It begins again when a step gives undefined, or rejects with ContainerNotFoundError. */
class Sharing {
  readonly #options: ReuseOptions;
  readonly #request: string;
  readonly #lease: DockerLease;
  readonly #cancel: AbortSignal;

  constructor(
    options: ReuseOptions,
    request: string,
    lease: DockerLease,
    cancel: AbortSignal,
  ) {
    this.#options = options;
    this.#request = request;
    this.#lease = lease;
    this.#cancel = cancel;
  }

  get #name(): string {
    return KEEPER_NAME + this.#request;
  }

  get #wait() {
    return { ref: false, signal: this.#cancel };
  }

  /** The keeper that has the name, else a new one. Undefined when the one that had the name ended. */
  async keeper(): Promise<Container | undefined> {
    const { docker } = this.#options;
    const found = await docker.containers.find(this.#name, this.#wait);
    if (found === undefined) return await this.#startKeeper();
    const { Config, State } = await found.inspect(this.#wait);
    if (Config?.Labels?.[KEEPER_LABEL] === undefined)
      throw new NameTakenError(this.#name, found.id);
    if (State?.Running === true) return found;
    await found.remove({ v: true, ...this.#wait });
    return undefined;
  }

  /** Undefined when another user was faster. */
  async #startKeeper(): Promise<Container | undefined> {
    const { docker, images, labels, source } = this.#options;
    const keeper = await startProgram(
      docker,
      {
        path: PATH,
        script: KEEPER_SCRIPT,
        body: {
          Image: images.reaper,
          // Process 1 collects the ended processes of the shared container, and
          // does so only while it waits for a job.
          Cmd: ['-c', `sh ${PATH} & wait "$!"`],
          Env: [`REQUEST=${this.#request}`],
          Labels: {
            ...labels,
            [REQUEST_LABEL]: this.#request,
            [KEEPER_LABEL]: this.#lease.id,
          },
          HostConfig: {
            AutoRemove: true,
            // The shared container is in the namespace of the keeper. The kernel
            // lets its root open the files of a process there, and so the socket
            // of the engine, unless that process has a capability more. This one
            // is not in the default set, and gives the keeper nothing that counts.
            CapAdd: ['BLOCK_SUSPEND'],
          },
        },
      },
      source,
      this.#cancel,
    );
    if (typeof keeper === 'string')
      throw new Error(
        `The keeper of a shared container does not reach the engine through ${source}, which its reaper does: ${keeper}`,
      );
    try {
      await keeper.rename(this.#name, this.#wait);
      return keeper;
    } catch (error) {
      void discard(keeper);
      if (error instanceof NameConflictError) return undefined;
      throw error;
    }
  }

  /** The container of the keeper, which each of its users can create. Undefined when it ended, or its keeper did. */
  async container(
    body: ContainerCreateRequest,
    keeper: Container,
  ): Promise<Container | undefined> {
    const container = await this.#createOrGet(body, keeper);
    if (container === undefined) return undefined;
    const { State } = await container.inspect(this.#wait);
    if (State?.Status === 'created' || State?.Running === true)
      return container;
    await container.remove({ v: true, ...this.#wait });
    return undefined;
  }

  async #createOrGet(
    body: ContainerCreateRequest,
    keeper: Container,
  ): Promise<Container | undefined> {
    const { docker, labels } = this.#options;
    try {
      const { container } = await docker.containers.createOrGet(
        {
          ...body,
          Labels: {
            ...labels,
            ...body.Labels,
            // Names no owner. An image that has the label of one would give it
            // to the container, and the reaper of that owner would remove it.
            [OWNER_LABEL]: '',
            [SHARED_LABEL]: keeper.id,
          },
          HostConfig: {
            ...body.HostConfig,
            AutoRemove: true,
            PidMode: `container:${keeper.id}`,
          },
        },
        // An abort can leave the container on the engine. It goes with its keeper.
        { name: SHARED_NAME + keeper.id, ...this.#wait },
      );
      return container;
    } catch (error) {
      if (!(error instanceof DockerEngineError)) throw error;
      // The engine also refuses a container whose keeper is gone.
      const { State } = await keeper.inspect(this.#wait);
      if (State?.Running === true) throw error;
      return undefined;
    }
  }
}
