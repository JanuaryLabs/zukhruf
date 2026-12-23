import {
  type Container,
  ContainerNotFoundError,
  type Docker,
  type ExecResult,
  type OwnedVolume,
  VolumeNotFoundError,
} from '@zukhruf/docker';

import { createdOrDiscarded } from './created-or-discarded.ts';
import {
  STEP_COMMAND_LABEL,
  STEP_CONTAINER_LABEL,
  STEP_LABEL,
  STEP_NUMBER_LABEL,
} from './labels.ts';
import type { UndoStep } from './undo-step.ts';

/** Linux starts no program with an argument of so many bytes or more (MAX_ARG_STRLEN counts the zero byte at its end). */
const ARGUMENT_LIMIT = 128 * 1024;

export interface CommandStepOptions {
  docker: Docker;
  /** The labels of the caller, without the one of the owner. */
  labels: Readonly<Record<string, string>>;
  /** The id of the lease of the owner. */
  owner: string;
  number: number;
  container: Container;
  command: readonly string[];
}

/** Resolves when the step is on the engine. */
export async function recordCommand(
  { docker, labels, owner, number, container, command }: CommandStepOptions,
  cancel: AbortSignal,
): Promise<UndoStep> {
  const tooLong = command.findIndex(
    (argument) => Buffer.byteLength(argument) >= ARGUMENT_LIMIT,
  );
  if (tooLong !== -1)
    throw new RangeError(
      `The argument ${tooLong} of the command has 128 KiB or more, and Linux starts no program with such an argument, so a reaper could not run the undo step.`,
    );
  // The caller can change its array later, and the volume cannot follow.
  const recorded = [...command];
  const volume = await createdOrDiscarded(
    docker.volumes.create(
      {
        Labels: {
          ...labels,
          [STEP_LABEL]: owner,
          [STEP_CONTAINER_LABEL]: container.id,
          [STEP_NUMBER_LABEL]: String(number),
          [STEP_COMMAND_LABEL]: quoted(recorded),
        },
      },
      { ref: false },
    ),
    (created) => created.remove({ ref: false }),
    cancel,
  );
  return new CommandStep(container, recorded, volume);
}

/** An undo step whose command runs in a container. Its volume records it for the reaper, and lives as long as the step. */
class CommandStep implements UndoStep {
  readonly #container: Container;
  readonly #command: string[];
  readonly #volume: OwnedVolume;

  constructor(container: Container, command: string[], volume: OwnedVolume) {
    this.#container = container;
    this.#command = command;
    this.#volume = volume;
  }

  async keep(): Promise<void> {
    await this.#volume.remove();
  }

  /** Rejects when the command failed. The step then stays, for another disposal or the reaper. */
  async [Symbol.asyncDispose](): Promise<void> {
    try {
      await this.#volume.inspect();
    } catch (error) {
      // keep(), an earlier disposal or the reaper ended the step.
      if (error instanceof VolumeNotFoundError) return;
      throw error;
    }
    await this.#undo();
    await this.#volume.remove();
  }

  async #undo(): Promise<void> {
    let result: ExecResult;
    try {
      result = await this.#container.exec({ Cmd: this.#command });
    } catch (cause) {
      // The change went with its container.
      if (cause instanceof ContainerNotFoundError) return;
      throw new Error(
        `The command of an undo step did not run to its end in the container ${this.#container.id}, so the step stays: ${quoted(this.#command)}`,
        { cause },
      );
    }
    if (result.exitCode !== 0)
      throw new Error(
        `The command of an undo step ended with exit code ${result.exitCode} in the container ${this.#container.id}, so the step stays: ${quoted(this.#command)}\n${result.output}`,
      );
  }
}

/** The arguments for `eval "set -- …"` of a shell. */
function quoted(command: readonly string[]): string {
  return command
    .map((argument) => `'${argument.replaceAll("'", String.raw`'\''`)}'`)
    .join(' ');
}
