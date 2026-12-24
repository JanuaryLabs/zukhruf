import assert from 'node:assert/strict';

import type { DockerOwner } from '@zukhruf/docker-reaper';

import { IMAGE } from './engine.ts';

/** A running container of no stack, which answers `joined` on port 5432. */
export async function outsider(owner: DockerOwner, signal: AbortSignal) {
  await using stack = new AsyncDisposableStack();
  const { container } = stack.use(
    await owner.container(
      {
        Image: IMAGE,
        Cmd: ['nc', '-lk', '-p', '5432', '-e', 'echo', 'joined'],
      },
      { signal },
    ),
  );
  await container.start();
  const { exitCode, output } = await container.exec(
    { Cmd: ['sh', '-c', 'until nc -z 127.0.0.1 5432; do sleep 0.1; done'] },
    { signal },
  );
  assert.equal(exitCode, 0, output);
  const disposal = stack.move();
  return {
    id: container.id,
    async state() {
      const { State, NetworkSettings } = await container.inspect();
      return {
        running: State?.Running,
        startedAt: State?.StartedAt,
        networks: Object.keys(NetworkSettings?.Networks ?? {}),
      };
    },
    [Symbol.asyncDispose]: () => disposal.disposeAsync(),
  };
}
