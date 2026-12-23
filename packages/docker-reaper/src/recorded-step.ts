import { randomUUID } from 'node:crypto';

import {
  type Docker,
  type OwnedVolume,
  VolumeNotFoundError,
} from '@zukhruf/docker';

import { createdOrDiscarded } from './created-or-discarded.ts';
import { STEP_LABEL } from './labels.ts';
import type { UndoStep } from './undo-step.ts';

export interface StepOptions {
  docker: Docker;
  /** The labels of the caller, without the one of the owner. */
  labels: Readonly<Record<string, string>>;
  /** The id of the lease of the owner. */
  owner: string;
}

/**
 * Records a step with the labels `what`, by which a reaper undoes the change.
 * `undo` does the same in this process, and gets the name of the volume of the
 * step. Resolves when the step is on the engine.
 */
export async function recordStep(
  { docker, labels, owner }: StepOptions,
  what: Readonly<Record<string, string>>,
  undo: (step: string) => Promise<void>,
  cancel: AbortSignal,
): Promise<UndoStep> {
  const volume = await createdOrDiscarded(
    docker.volumes.create(
      {
        // `docker volume prune` removes a volume that has no name of its own.
        Name: `zukhruf-docker-reaper-step-${randomUUID()}`,
        Labels: { ...labels, [STEP_LABEL]: owner, ...what },
      },
      { ref: false },
    ),
    (created) => created.remove({ ref: false }),
    cancel,
  );
  return new RecordedStep(volume, undo);
}

/** Its volume records it for the reaper, and lives as long as the step. */
class RecordedStep implements UndoStep {
  readonly #volume: OwnedVolume;
  readonly #undo: (step: string) => Promise<void>;

  constructor(volume: OwnedVolume, undo: (step: string) => Promise<void>) {
    this.#volume = volume;
    this.#undo = undo;
  }

  async keep(): Promise<void> {
    await this.#volume.remove();
  }

  /** Rejects when the change was not undone. The step then stays, for another disposal or the reaper. */
  async [Symbol.asyncDispose](): Promise<void> {
    try {
      await this.#volume.inspect();
    } catch (error) {
      // keep(), an earlier disposal or the reaper ended the step.
      if (error instanceof VolumeNotFoundError) return;
      throw error;
    }
    await this.#undo(this.#volume.name);
    await this.#volume.remove();
  }
}
