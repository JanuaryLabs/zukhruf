import { randomUUID } from 'node:crypto';

import type { Docker } from '@zukhruf/docker';

/** A name for the `ComposeStack` of one test, and what the engine keeps of it. The disposal removes that. */
export function keptImages(docker: Docker) {
  const name = `test-${randomUUID()}`;
  const list = () =>
    docker.images.list({
      filters: { label: [`dev.zukhruf.compose-stack.kept=${name}`] },
    });
  return {
    name,
    /** Each tag, and the id of an image that has none. */
    async tags() {
      return (await list()).flatMap(({ Id, RepoTags = [] }) =>
        RepoTags.length === 0 ? [Id] : RepoTags,
      );
    },
    async [Symbol.asyncDispose]() {
      for (const { Id } of await list())
        await docker.images.remove(Id, { force: true });
    },
  };
}
