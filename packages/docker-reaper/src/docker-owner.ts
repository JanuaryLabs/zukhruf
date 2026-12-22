import { addAbortListener } from 'node:events';

import { Future, RefCount, untilAborted } from '@zukhruf/async';
import {
  type CancelOptions,
  type Docker,
  DockerError,
  type EngineApi,
  type OwnedContainer,
} from '@zukhruf/docker';
import { type DockerLease, DockerLeases } from '@zukhruf/docker-lease';
import type { Lease } from '@zukhruf/lease';

import type { LeasedContainer } from './leased-container.ts';
import { NamespacedContainer } from './namespaced-container.ts';

/**
 * Its value is the id of the lease of the owner. The number is the protocol of
 * the package, so a reaper never judges an owner of a form that it does not
 * know (ADR 0002).
 */
const OWNER_LABEL = 'dev.zukhruf.docker-reaper.owner.v1';

export interface DockerOwnerOptions {
  /** The client of the engine. The caller owns it, and it must live longer than the owner. */
  docker: Docker;
  /** Images on the engine. The package never pulls them. */
  images: {
    /** `sh`, `cat`, `head`, `timeout` and `mkfifo`, for leases. */
    lease: string;
    /** The Docker CLI and `sh`, for reapers, keepers and the helper that removes a folder. */
    reaper: string;
  };
  /** On each object, to tell whose leftover it is, for example the repository. */
  labels?: Readonly<Record<string, string>>;
}

/** Whether a call asked for the lease of the owner. A start that failed gives `none` again. */
type Start = { phase: 'none' } | { phase: 'begun'; lease: Future<DockerLease> };

/** What this process creates on one engine goes when the process ends or disposes the owner. */
export class DockerOwner implements Lease, AsyncDisposable {
  readonly #docker: Docker;
  readonly #leases: DockerLeases;
  readonly #labels: Readonly<Record<string, string>>;
  readonly #lost = new AbortController();
  /** Aborts at the loss and at the disposal. Its reason is the one of each later call. */
  readonly #ended = new AbortController();
  #start: Start = { phase: 'none' };

  constructor({ docker, images, labels = {} }: DockerOwnerOptions) {
    this.#docker = docker;
    this.#leases = new DockerLeases({ docker, image: images.lease, labels });
    this.#labels = labels;
  }

  /** Aborts with LeaseLostError when the owner lost its lease, because its connection was cut. */
  get signal(): AbortSignal {
    return this.#lost.signal;
  }

  /**
   * Creates a container that ends with this process. The caller starts it.
   * With `firstProcess`, the program of the container is process 1, and the
   * container stays when it stops.
   */
  async container(
    body: EngineApi.ContainerCreateRequest,
    {
      signal,
      firstProcess = false,
    }: CancelOptions & { firstProcess?: boolean } = {},
  ): Promise<LeasedContainer> {
    using _waiting = waits.hold();
    const ended = this.#ended.signal;
    const cancel =
      signal === undefined ? ended : AbortSignal.any([signal, ended]);
    cancel.throwIfAborted();
    const owner = await untilAborted(this.#lease().wait(), cancel);
    const labelled = {
      ...body,
      Labels: { ...this.#labels, ...body.Labels, [OWNER_LABEL]: owner.id },
    };
    if (firstProcess) {
      const container = await this.#create(labelled, cancel);
      return {
        container,
        signal: this.signal,
        [Symbol.asyncDispose]: () => container[Symbol.asyncDispose](),
      };
    }
    const lease = await this.#leases.hold({ signal: cancel });
    try {
      const container = await this.#create(
        {
          ...labelled,
          HostConfig: {
            ...body.HostConfig,
            AutoRemove: true,
            PidMode: `container:${lease.id}`,
          },
        },
        cancel,
      );
      return new NamespacedContainer(container, lease, ended);
    } catch (error) {
      lease.abandon();
      throw error;
    }
  }

  /** Gives the leases up. Does not wait for the engine. */
  async [Symbol.asyncDispose](): Promise<void> {
    this.#ended.abort(
      new Error('The owner is disposed. Make a new DockerOwner.'),
    );
  }

  /** The lease of the owner. All calls share its start. */
  #lease(): Future<DockerLease> {
    if (this.#start.phase === 'begun') return this.#start.lease;
    const lease = Future.run(() => this.#hold());
    this.#start = { phase: 'begun', lease };
    return lease;
  }

  /** Only the end of the owner cancels it, because all callers wait for it. */
  async #hold(): Promise<DockerLease> {
    const ended = this.#ended.signal;
    try {
      const lease = await this.#leases.hold({ signal: ended });
      addAbortListener(lease.signal, () => {
        const { reason } = lease.signal;
        // First, so that a call from a listener of the owner's signal rejects.
        this.#ended.abort(reason);
        this.#lost.abort(reason);
      });
      addAbortListener(ended, () => lease.abandon());
      return lease;
    } catch (error) {
      this.#start = { phase: 'none' };
      throw error;
    }
  }

  /**
   * The create itself takes no signal: the engine can finish a create whose
   * request ended, and nobody would know its container. An abort ends the
   * wait, and the container that still comes is removed.
   */
  async #create(
    body: EngineApi.ContainerCreateRequest,
    cancel: AbortSignal,
  ): Promise<OwnedContainer> {
    const creating = this.#docker.containers.create(body, { ref: false });
    try {
      return await untilAborted(creating, cancel);
    } catch (error) {
      // The caller already has its reason, so a create that failed says nothing new.
      creating.then(discard, () => undefined);
      throw error;
    }
  }
}

/** Removes a container that no caller knows. When that fails, it still has the label of its owner, by which others find it. */
async function discard(container: OwnedContainer): Promise<void> {
  try {
    await container.remove({ force: true, v: true, ref: false });
  } catch (error) {
    if (!(error instanceof DockerError)) throw error;
  }
}

/**
 * Keeps the process running while a call waits, because no request of the
 * package does: a create that its caller left can stay without an answer.
 */
const waits = new RefCount(idlePort());

/** A port that keeps no message and, once ref'd, keeps this process running. */
function idlePort(): MessagePort {
  const { port1 } = new MessageChannel();
  port1.start();
  port1.unref();
  return port1;
}
