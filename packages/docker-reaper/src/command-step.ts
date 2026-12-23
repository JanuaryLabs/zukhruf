import {
  type Container,
  ContainerNotFoundError,
  type ExecResult,
} from '@zukhruf/docker';

import {
  STEP_COMMAND_LABEL,
  STEP_CONTAINER_LABEL,
  STEP_NUMBER_LABEL,
} from './labels.ts';
import { type StepOptions, recordStep } from './recorded-step.ts';
import type { UndoStep } from './undo-step.ts';

/** Linux starts no program with an argument of so many bytes or more (MAX_ARG_STRLEN counts the zero byte at its end). */
const ARGUMENT_LIMIT = 128 * 1024;

export interface CommandStepOptions extends StepOptions {
  number: number;
  container: Container;
  command: readonly string[];
}

/** Resolves when the step is on the engine. */
export async function recordCommand(
  { number, container, command, ...options }: CommandStepOptions,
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
  return await recordStep(
    options,
    {
      [STEP_CONTAINER_LABEL]: container.id,
      [STEP_NUMBER_LABEL]: String(number),
      [STEP_COMMAND_LABEL]: quoted(recorded),
    },
    () => runCommand(container, recorded),
    cancel,
  );
}

async function runCommand(
  container: Container,
  command: string[],
): Promise<void> {
  let result: ExecResult;
  try {
    result = await container.exec({ Cmd: command });
  } catch (cause) {
    // The change went with its container.
    if (cause instanceof ContainerNotFoundError) return;
    throw new Error(
      `The command of an undo step did not run to its end in the container ${container.id}, so the step stays: ${quoted(command)}`,
      { cause },
    );
  }
  if (result.exitCode !== 0)
    throw new Error(
      `The command of an undo step ended with exit code ${result.exitCode} in the container ${container.id}, so the step stays: ${quoted(command)}\n${result.output}`,
    );
}

/** The arguments for `eval "set -- …"` of a shell. */
function quoted(command: readonly string[]): string {
  return command
    .map((argument) => `'${argument.replaceAll("'", String.raw`'\''`)}'`)
    .join(' ');
}
