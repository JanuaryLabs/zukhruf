import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';

import type { Container, Docker, EngineApi } from '@zukhruf/docker';

import { IMAGES } from './images.ts';
import { OWNER_LABEL, REAPER_LABEL } from './labels.ts';

/** The id of the owner that gave `Labels`. */
export function ownerId(Labels: Readonly<Record<string, string>>): string {
  const id = Labels[OWNER_LABEL];
  if (id === undefined) throw new Error('the labels name no owner');
  return id;
}

/** The only reaper of the owner that gave `Labels`. */
export async function findReaper(
  docker: Docker,
  Labels: Record<string, string>,
) {
  const reapers = await docker.containers.list({
    filters: { label: [`${REAPER_LABEL}=${ownerId(Labels)}`] },
  });
  assert.equal(reapers.length, 1);
  const reaper = await docker.containers.find(reapers[0]?.Id ?? '');
  assert.ok(reaper);
  return reaper;
}

/** Waits for a reaper of the owner of `Labels` that is none of `before` and that answered. */
export async function nextReaper(
  docker: Docker,
  Labels: Record<string, string>,
  before: readonly string[],
  signal: AbortSignal,
): Promise<Container> {
  const filters = { label: [`${REAPER_LABEL}=${ownerId(Labels)}`] };
  for (;;) {
    signal.throwIfAborted();
    const next = (await docker.containers.list({ filters })).find(
      ({ Id }) => !before.includes(Id),
    );
    const reaper = next && (await docker.containers.find(next.Id));
    if (reaper === undefined) continue;
    for await (const { data } of reaper.followLogs({ signal }))
      if (data.toString().startsWith('ready\n')) return reaper;
  }
}

/** Collects what happens to the containers with `label` from now on, until the disposal. */
export async function watchActions(docker: Docker, label: string) {
  const events = await docker.watch({
    filters: { label: [label], type: ['container'] },
  });
  const actions: string[] = [];
  events.on('data', ({ Action }: EngineApi.EventMessage) => {
    actions.push(String(Action));
  });
  const count = (action: string) =>
    actions.filter((one) => one === action).length;
  return {
    count,
    /** Waits until `action` happened so many times. */
    async until(action: string, times: number, signal: AbortSignal) {
      while (count(action) < times) {
        signal.throwIfAborted();
        await setImmediate();
      }
    },
    [Symbol.dispose]: () => void events.destroy(),
  };
}

/** A name of the image of the reaper that a test takes away and gives back. */
export function reaperImage({ docker, run }: { docker: Docker; run: string }) {
  const name = `zukhruf-reaper-test:${run}`;
  const give = () => docker.images.tag(IMAGES.reaper, name);
  const take = () => docker.images.remove(name, { force: true });
  return { images: { ...IMAGES, reaper: name }, give, take };
}

/** The lines of a reaper for each try that failed and for each event that starts a new one, but for those of a container. */
export async function* readTurns(reaper: Container, signal: AbortSignal) {
  for await (const { data } of reaper.followLogs({ signal }))
    for (const line of data.toString().split('\n'))
      if (/ left, again /.test(line) && !line.startsWith('container/'))
        yield line;
}
