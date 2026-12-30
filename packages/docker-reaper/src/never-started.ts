import { delay } from '@zukhruf/async';
import { Docker } from '@zukhruf/docker';

/** Milliseconds between the looks: the engine can finish a create after its client is gone. */
const PAUSES = [100, 200, 400, 800, 1600, 3200, 6400, 12_800, 25_600];

/** Removes the containers with the label that were created and never started. */
export async function removeNeverStarted(
  host: string,
  label: string,
): Promise<void> {
  await using docker = await Docker.connect({ clock: globalThis, host });
  for (const pause of [0, ...PAUSES]) {
    await delay(pause, { clock: globalThis, signal: undefined });
    const created = await docker.containers.list({
      all: true,
      filters: { label: [label], status: ['created'] },
    });
    // The next look tries again what failed, such as a removal beside a reaper's.
    await Promise.allSettled(
      created.map(async ({ Id }) =>
        (await docker.containers.find(Id))?.remove({ v: true }),
      ),
    );
  }
}
