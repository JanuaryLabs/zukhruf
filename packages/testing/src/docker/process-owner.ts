import pMemoize from 'p-memoize';

import type {
  CancelOptions,
  Container,
  Docker,
  EngineApi,
  OwnedContainer,
} from '@zukhruf/docker';
import {
  DockerOwner,
  type LeasedContainer,
  type SharedContainer,
} from '@zukhruf/docker-reaper';

import { LEASE_IMAGE, REAPER_IMAGE } from './images.ts';
import { pullingMissingImages } from './pull-missing-images.ts';

/**
 * What this process creates on one engine through `DockerOwner` of
 * `@zukhruf/docker-reaper`. The process never disposes its owner: the kernel
 * closes the connection of the owner at the exit, and the reaper then removes
 * what is left.
 */
export class ProcessOwner {
  readonly #docker: Docker;
  #owner: DockerOwner;

  constructor(docker: Docker) {
    this.#docker = docker;
    this.#owner = this.#create();
  }

  /** The owner. One that was lost stays lost, so the next call gets a new one. */
  get current(): DockerOwner {
    if (this.#owner.signal.aborted) this.#owner = this.#create();
    return this.#owner;
  }

  /**
   * Creates a container that this process owns, and pulls what the engine
   * does not have for it. It stays when it stops, with its logs and its exit
   * code. A create that fails or is aborted leaves no container.
   */
  async container(
    body: EngineApi.ContainerCreateRequest,
    { name, ...cancel }: CancelOptions & { name?: string | undefined } = {},
  ): Promise<ProcessContainer> {
    const created = new ProcessContainer(
      await pullingMissingImages(
        this.#docker,
        () => this.current.container(body, { ...cancel, firstProcess: true }),
        cancel,
      ),
    );
    if (name === undefined) return created;
    try {
      await created.container.rename(name, cancel);
      return created;
    } catch (error) {
      await using _removal = created;
      throw error;
    }
  }

  /**
   * The container that this process uses with each other process that asks for
   * the same `request`. The process keeps the use until it exits, so the
   * container runs on between two tests. The next call after the container or
   * the owner was lost begins another use. A call has no signal, because all
   * its callers in this process share it.
   */
  readonly shared = pMemoize(
    async (request: EngineApi.ContainerCreateRequest): Promise<ContainerUse> =>
      new ContainerUse(
        await pullingMissingImages(
          this.#docker,
          () => this.current.reuse(request),
          {},
        ),
      ),
    {
      // The same request in another order is another use of the same container.
      cacheKey: ([request]) => JSON.stringify(request),
      cache: new Uses(),
    },
  );

  /** Makes no call to the engine: an owner starts at its first use. */
  #create(): DockerOwner {
    return new DockerOwner({
      docker: this.#docker,
      images: { lease: LEASE_IMAGE, reaper: REAPER_IMAGE },
      clock: globalThis,
    });
  }
}

/** The use that this process has of a shared container. */
class ContainerUse {
  readonly #shared: SharedContainer;
  readonly #left = new AbortController();

  constructor(shared: SharedContainer) {
    this.#shared = shared;
  }

  get container(): Container {
    return this.#shared.container;
  }

  /** Whether the use goes on: the container is there, and no caller left it. */
  get lasts(): boolean {
    return !this.#left.signal.aborted && !this.#shared.signal.aborted;
  }

  /** Ends the use of a container that is dead, so the next `shared()` begins another. */
  async leave(): Promise<void> {
    this.#left.abort();
    await this.#shared[Symbol.asyncDispose]();
  }
}

/** The uses of a process by their request. One that ended is as none. */
class Uses extends Map<string, ContainerUse> {
  override has(key: string): boolean {
    return this.get(key)?.lasts === true;
  }
}

/**
 * A container that goes with its owner. When the owner is lost while this
 * process lives, the reaper removes the container, and each later call would
 * only say that the container or its server is not there.
 */
export class ProcessContainer implements AsyncDisposable {
  /**
   * The container, whose calls reject with the loss of the owner as their
   * `cause` once it is lost. It is a Proxy, because an OwnedContainer has
   * private fields: nothing else can be one and add to its calls.
   */
  readonly container: OwnedContainer;
  readonly #leased: LeasedContainer;

  constructor(leased: LeasedContainer) {
    this.#leased = leased;
    const dispose = () => leased[Symbol.asyncDispose]();
    this.container = new Proxy(leased.container, {
      get: (container, key) => {
        const member: unknown =
          key === Symbol.asyncDispose
            ? dispose
            : Reflect.get(container, key, container);
        if (typeof member !== 'function' || key === 'constructor')
          return member;
        return (...args: unknown[]) =>
          this.#explaining(Reflect.apply(member, container, args));
      },
    });
  }

  /** Aborts with LeaseLostError when the owner is lost before the disposal. */
  get signal(): AbortSignal {
    return this.#leased.signal;
  }

  /** `error`, or the loss of the owner as the reason of `error`. */
  failure(error: unknown): unknown {
    const { signal } = this;
    if (!signal.aborted) return error;
    if (Error.isError(error) && error.cause === signal.reason) return error;
    return new Error(
      `Container ${this.#leased.container.id} is gone, because this process lost its owner on the engine: ${Error.isError(error) ? error.message : String(error)}`,
      { cause: signal.reason },
    );
  }

  /** Removes the container. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.container[Symbol.asyncDispose]();
  }

  /** The result of a call: a promise, or the chunks of followLogs(), rejects with failure(). */
  #explaining(result: unknown): unknown {
    if (result instanceof Promise)
      return result.catch((error: unknown) => {
        throw this.failure(error);
      });
    if (isAsyncIterable(result)) return this.#iterating(result);
    return result;
  }

  async *#iterating(chunks: AsyncIterable<unknown>): AsyncGenerator<unknown> {
    try {
      yield* chunks;
    } catch (error) {
      throw this.failure(error);
    }
  }
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === 'object' && value !== null && Symbol.asyncIterator in value
  );
}
