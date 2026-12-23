import { untilAborted } from '@zukhruf/async';
import { DockerError } from '@zukhruf/docker';

/**
 * The create itself takes no signal: the engine can finish a create whose
 * request ended, and nobody would know what it made. An abort ends the wait,
 * and what still comes is removed.
 */
export async function createdOrDiscarded<T>(
  creating: Promise<T>,
  remove: (created: T) => Promise<void>,
  cancel: AbortSignal,
): Promise<T> {
  try {
    return await untilAborted(creating, cancel);
  } catch (error) {
    // The caller already has its reason, so a create that failed says nothing new.
    creating.then(
      (created) => discarded(remove(created)),
      () => undefined,
    );
    throw error;
  }
}

/** The removal of an object that no caller knows. When that fails, it still has a label that names its owner, by which a reaper finds it. */
export async function discarded(removal: Promise<void>): Promise<void> {
  try {
    await removal;
  } catch (error) {
    if (!(error instanceof DockerError)) throw error;
  }
}
