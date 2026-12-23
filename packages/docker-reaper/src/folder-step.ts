import { posix } from 'node:path';

import {
  BindSourceNotFoundError,
  type Docker,
  type ExecResult,
} from '@zukhruf/docker';

import { HELPER_NAME, PARENT, REMOVE_SCRIPT } from './folder-helper.ts';
import { STEP_FOLDER_LABEL } from './labels.ts';
import { type StepOptions, recordStep } from './recorded-step.ts';
import type { UndoStep } from './undo-step.ts';

export interface FolderStepOptions extends StepOptions {
  /** The image of the reaper, for the container that removes the folder. */
  image: string;
  path: string;
}

/** Resolves when the step is on the engine. */
export async function recordFolder(
  { image, path, ...options }: FolderStepOptions,
  cancel: AbortSignal,
): Promise<UndoStep> {
  const folder = normalized(path);
  const { docker, labels } = options;
  return await recordStep(
    options,
    { [STEP_FOLDER_LABEL]: folder },
    (step) =>
      removeFolder(docker, { image, labels, name: HELPER_NAME + step }, folder),
    cancel,
  );
}

/** The path that goes on the label, so that the label shows what is removed. */
function normalized(path: string): string {
  const shown = JSON.stringify(path);
  if (!posix.isAbsolute(path))
    throw new RangeError(
      `The path ${shown} is not absolute, so it names no folder of the engine's host.`,
    );
  // The shell of the reaper drops a zero byte, and the CSV of `docker run
  // --mount` the first sign of CR LF. Each would name another folder.
  if (/\0|\r\n/.test(path))
    throw new RangeError(
      `The path ${shown} has a zero byte or a CR LF, which a reaper cannot give to the engine.`,
    );
  const folder = posix.resolve(path);
  if (folder === '/')
    throw new RangeError(
      `The path ${shown} is the root of the engine's host, which no step removes.`,
    );
  return folder;
}

async function removeFolder(
  docker: Docker,
  {
    image,
    labels,
    name,
  }: { image: string; labels: Readonly<Record<string, string>>; name: string },
  folder: string,
): Promise<void> {
  let result: ExecResult;
  try {
    result = await docker.containers.run(
      {
        Image: image,
        Entrypoint: ['sh'],
        Cmd: ['-c', REMOVE_SCRIPT, 'sh', posix.basename(folder)],
        Labels: labels,
        HostConfig: {
          NetworkMode: 'none',
          // `Binds` would make a parent that is missing.
          Mounts: [
            {
              Type: 'bind',
              Source: posix.dirname(folder),
              Target: PARENT,
              // What is mounted in the folder belongs to another place.
              BindOptions: { NonRecursive: true },
            },
          ],
        },
      },
      { name },
    );
  } catch (cause) {
    // The folder went with its parent, or was never there.
    if (cause instanceof BindSourceNotFoundError) return;
    throw new Error(
      `The container that removes the folder ${folder} did not run to its end, so the step stays.`,
      { cause },
    );
  }
  if (result.exitCode !== 0)
    throw new Error(
      `The folder ${folder} was not removed, so the step stays:\n${result.output}`,
    );
}
