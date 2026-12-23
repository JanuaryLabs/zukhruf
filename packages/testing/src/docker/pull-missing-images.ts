import {
  type CancelOptions,
  type Docker,
  ImageNotFoundError,
} from '@zukhruf/docker';

/**
 * Runs `create`, and again after a pull of each image that the engine does
 * not have, as `docker run` pulls. One create can miss more than one: a
 * container needs its own image, and the first one of a process also those of
 * the lease and of the reaper. An image that is missing again after its pull
 * is the error.
 */
export async function pullingMissingImages<T>(
  { images }: Pick<Docker, 'images'>,
  create: () => Promise<T>,
  cancel: CancelOptions,
): Promise<T> {
  const pulled = new Set<string>();
  for (;;) {
    try {
      return await create();
    } catch (error) {
      if (!(error instanceof ImageNotFoundError) || pulled.has(error.image))
        throw error;
      pulled.add(error.image);
      await images.pull(error.image, cancel);
    }
  }
}
