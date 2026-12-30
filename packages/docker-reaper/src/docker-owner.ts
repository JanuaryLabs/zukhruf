import { addAbortListener } from 'node:events';

import {
  type Clock,
  Future,
  IdleHandle,
  RefCount,
  untilAborted,
} from '@zukhruf/async';
import {
  type CancelOptions,
  type Container,
  type ContainerCreateRequest,
  type Docker,
} from '@zukhruf/docker';
import { type DockerLease, DockerLeases } from '@zukhruf/docker-lease';
import { type Lease, LeaseLostError } from '@zukhruf/lease';

import { recordCommand } from './command-step.ts';
import { createContainer } from './create-container.ts';
import { FirstProcessContainer } from './first-process-container.ts';
import { recordFolder } from './folder-step.ts';
import { OWNER_LABEL, OWNER_LEASE_LABEL } from './labels.ts';
import type { LeasedContainer } from './leased-container.ts';
import { NamespacedContainer } from './namespaced-container.ts';
import { ReaperWatch } from './reaper-watch.ts';
import { reuseContainer } from './reuse-container.ts';
import type { SharedContainer } from './shared-container.ts';
import { startGuard } from './start-guard.ts';
import {
  type ReaperOptions,
  likelySources,
  startReaper,
} from './start-reaper.ts';
import type { UndoStep } from './undo-step.ts';

export interface DockerOwnerOptions {
  /** The client of the engine. The caller owns it, and it must live longer than the owner. */
  docker: Docker;
  /** Images on the engine. The package never pulls them. */
  images: {
    /** `sh`, `cat`, `head`, `timeout` and `mkfifo`, for leases. */
    lease: string;
    /** The Docker CLI and the tools of BusyBox, as `docker:<version>-cli` has them, for reapers, keepers and the helper that removes a folder. */
    reaper: string;
  };
  /** On each object, to tell whose leftover it is, for example the repository. */
  labels?: Readonly<Record<string, string>>;
  /** What the pauses of the owner and the time that a reaper ran count on: `globalThis`, or a fake clock in a test. */
  clock: Clock;
}

/** What an owner has once its lease is held and its reaper answered. */
interface Started {
  /** The labels of each object of the owner. */
  labels: Readonly<Record<string, string>> & {
    readonly [OWNER_LABEL]: string;
  };
  /** Gives the leases of its containers. */
  leases: DockerLeases;
  /** The path of the socket that its reaper reaches the engine through. */
  source: string;
}

/** Whether a call asked for the start of the owner. A start that failed gives `none` again. */
type Start = { phase: 'none' } | { phase: 'begun'; started: Future<Started> };

/** What this process creates on one engine goes when the process ends or disposes the owner. */
export class DockerOwner implements Lease, AsyncDisposable {
  /** The client of the engine that this owner is on. The caller of the constructor owns it. */
  readonly docker: Docker;
  readonly #images: DockerOwnerOptions['images'];
  readonly #labels: Readonly<Record<string, string>>;
  readonly #clock: Clock;
  readonly #lost = new AbortController();
  /** Aborts at the loss and at the disposal. Its reason is the one of each later call. */
  readonly #ended = new AbortController();
  #start: Start = { phase: 'none' };
  #steps = 0;

  constructor({ docker, images, labels = {}, clock }: DockerOwnerOptions) {
    this.docker = docker;
    this.#clock = clock;
    this.#images = images;
    this.#labels = labels;
  }

  /**
   * Aborts with LeaseLostError when the owner lost its lease, because its
   * connection was cut, or gave it up, because no reaper starts any more. The
   * `cause` of the error tells why.
   */
  get signal(): AbortSignal {
    return this.#lost.signal;
  }

  /**
   * Creates a container that ends with this process. The caller starts it.
   * With `firstProcess`, the program of the container is process 1, and the
   * container stays when it stops.
   */
  async container(
    body: ContainerCreateRequest,
    {
      signal,
      firstProcess = false,
    }: CancelOptions & { firstProcess?: boolean } = {},
  ): Promise<LeasedContainer> {
    using _waiting = waits.hold();
    const ended = this.#ended.signal;
    const cancel = this.#cancel(signal);
    const { labels, leases } = await this.#started(cancel);
    const labelled = {
      ...body,
      Labels: {
        ...labels,
        ...body.Labels,
        [OWNER_LABEL]: labels[OWNER_LABEL],
      },
    };
    if (firstProcess)
      return new FirstProcessContainer(
        await createContainer(this.docker, labelled, cancel),
        ended,
      );
    const lease = await leases.hold({ signal: cancel });
    try {
      const container = await createContainer(
        this.docker,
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

  /**
   * The labels that give a volume, a network or an image to this owner, so
   * that it goes with this process. Resolves when the reaper answered.
   */
  async labels({ signal }: CancelOptions = {}): Promise<
    Readonly<Record<string, string>>
  > {
    using _waiting = waits.hold();
    return (await this.#started(this.#cancel(signal))).labels;
  }

  /**
   * Records a command that undoes a change in a container which others use too.
   * Call it before the change: the reaper runs the command when this process
   * ends first, so the command must also succeed when the change never
   * happened. It runs as the user of the container.
   *
   * Everybody who can use the engine can read the command. So give it no
   * credential: let it read one from the environment of the container.
   */
  async undoIn(
    container: Container,
    command: readonly string[],
    { signal }: CancelOptions = {},
  ): Promise<UndoStep> {
    using _waiting = waits.hold();
    const cancel = this.#cancel(signal);
    const { labels } = await this.#started(cancel);
    return await recordCommand(
      {
        docker: this.docker,
        labels: this.#labels,
        owner: labels[OWNER_LABEL],
        number: this.#steps++,
        container,
        command,
      },
      cancel,
    );
  }

  /**
   * Records a folder of the engine's host that goes with this process, with all
   * that is in it. Call it before you make the folder. When this process ends
   * first, the reaper removes the folder once no container of this owner is
   * left, because a container can write to it. A folder that is missing is no
   * error. The disposal of the step does not wait for the containers.
   *
   * The path is absolute and no root. One that starts with a drive letter, such
   * as `C:\Temp\x`, is a path of a Windows host, whatever the platform of this
   * process. A UNC path is refused. A `..` is resolved by its text, not through
   * links. What is mounted in the folder is detached and keeps its
   * content.
   */
  async folder(
    path: string,
    { signal }: CancelOptions = {},
  ): Promise<UndoStep> {
    using _waiting = waits.hold();
    const cancel = this.#cancel(signal);
    const { labels } = await this.#started(cancel);
    return await recordFolder(
      {
        docker: this.docker,
        image: this.#images.reaper,
        labels: this.#labels,
        owner: labels[OWNER_LABEL],
        path,
      },
      cancel,
    );
  }

  /**
   * Gives the container that all processes share which ask for the same body,
   * in any order of its keys. The caller starts it, and a start of one that
   * runs is no error. The disposal ends the use of this process, and the
   * container ends with its last user. When it does not answer, remove it: the
   * next call creates a new one, and the signal of each user aborts.
   */
  async reuse(
    body: ContainerCreateRequest,
    { signal }: CancelOptions = {},
  ): Promise<SharedContainer> {
    // The caller can change its object while this call waits.
    const request = structuredClone(body);
    using _waiting = waits.hold();
    const cancel = this.#cancel(signal);
    const { labels, source } = await this.#started(cancel);
    return await reuseContainer(
      {
        docker: this.docker,
        images: this.#images,
        labels: this.#labels,
        owner: labels[OWNER_LABEL],
        source,
        clock: this.#clock,
      },
      request,
      this.#ended.signal,
      cancel,
    );
  }

  /** Gives the leases up. Does not wait for the engine or the reaper. */
  async [Symbol.asyncDispose](): Promise<void> {
    this.#ended.abort(
      new Error('The owner is disposed. Make a new DockerOwner.'),
    );
  }

  /** What ends the wait of one caller: its own signal, or the end of the owner. */
  #cancel(signal: AbortSignal | undefined): AbortSignal {
    const ended = this.#ended.signal;
    return signal === undefined ? ended : AbortSignal.any([signal, ended]);
  }

  /** All calls share one start. */
  async #started(cancel: AbortSignal): Promise<Started> {
    cancel.throwIfAborted();
    if (this.#start.phase === 'none')
      this.#start = {
        phase: 'begun',
        started: Future.run(() => this.#begin()),
      };
    return untilAborted(this.#start.started.wait(), cancel);
  }

  /** Only the end of the owner cancels it, because all callers wait for it. */
  async #begin(): Promise<Started> {
    try {
      const { lease, source } = await this.#hold();
      const labels = { ...this.#labels, [OWNER_LABEL]: lease.id };
      return {
        labels,
        leases: new DockerLeases({
          docker: this.docker,
          image: this.#images.lease,
          labels,
        }),
        source,
      };
    } catch (error) {
      this.#start = { phase: 'none' };
      throw error;
    }
  }

  #lose(reason: unknown): void {
    // First, so that a call from a listener of the owner's signal rejects.
    this.#ended.abort(reason);
    this.#lost.abort(reason);
  }

  /** The lease of the owner, with a reaper that waits for its end, and the socket of that reaper. */
  async #hold(): Promise<{ lease: DockerLease; source: string }> {
    const ended = this.#ended.signal;
    using guard = await startGuard(this.docker);
    const labels = { ...this.#labels, ...guard.labels };
    const lease = await new DockerLeases({
      docker: this.docker,
      image: this.#images.lease,
      labels: { ...labels, [OWNER_LEASE_LABEL]: 'true' },
    }).hold({ signal: ended });
    addAbortListener(lease.signal, () => this.#lose(lease.signal.reason));
    const abandoning = addAbortListener(ended, () => lease.abandon());
    try {
      const reaper: ReaperOptions = {
        docker: this.docker,
        image: this.#images.reaper,
        labels,
        owner: lease.id,
      };
      const first = await startReaper(
        reaper,
        likelySources(this.docker),
        ended,
      );
      guard.release();
      new ReaperWatch(reaper, ended, this.#clock)
        .run(first)
        .catch((cause: unknown) =>
          this.#lose(new LeaseLostError(lease.id, { cause })),
        );
      return { lease, source: first.source };
    } catch (error) {
      abandoning[Symbol.dispose]();
      lease.abandon();
      throw error;
    }
  }
}

/**
 * Keeps the process running while a call waits, because no request of the
 * package does: a create that its caller left can stay without an answer.
 */
const waits = new RefCount(new IdleHandle());
