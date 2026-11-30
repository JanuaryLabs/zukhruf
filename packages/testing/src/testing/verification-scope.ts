import { docker } from './engine-client.ts';

/**
 * The label that gives the servers of one test a scope of their own: the
 * label is part of each request, so a scope gets shared servers of its own.
 */
export const VERIFICATION = 'dev.zukhruf.testing.verification';

/** Removes the containers, with their volumes, that a test created under the scope `scope`. */
export async function removeScope(scope: string): Promise<void> {
  for (const { Id } of await docker.containers.list({
    all: true,
    filters: { label: [`${VERIFICATION}=${scope}`] },
  }))
    await (await docker.containers.find(Id))?.remove({ force: true, v: true });
}
