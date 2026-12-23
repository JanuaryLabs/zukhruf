import assert from 'node:assert/strict';

import type { Container, Docker } from '@zukhruf/docker';

import { SHARED_LABEL } from './labels.ts';

/** The start of the name by which a user finds a keeper. */
export const KEEPER_NAME = 'zukhruf-docker-reaper-keeper-';

/** The keeper of a shared container. */
export async function findKeeper(docker: Docker, shared: Container) {
  const { Config } = await shared.inspect();
  const keeper = await docker.containers.find(
    Config?.Labels?.[SHARED_LABEL] ?? '',
  );
  assert.ok(keeper);
  return keeper;
}

export async function readName(container: Container) {
  return (await container.inspect()).Name?.slice(1) ?? '';
}

/** Waits until the keeper gave up the name by which a user finds it. */
export async function retired(keeper: Container, signal: AbortSignal) {
  while (!(await readName(keeper)).startsWith(`${KEEPER_NAME}ended-`))
    signal.throwIfAborted();
}

/** Waits until the engine does not have the container any more. */
export async function gone(
  docker: Docker,
  { id }: Container,
  signal: AbortSignal,
) {
  while ((await docker.containers.find(id)) !== undefined)
    signal.throwIfAborted();
}
