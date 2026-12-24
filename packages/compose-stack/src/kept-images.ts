import { isDeepStrictEqual } from 'node:util';

import type { Compose } from '@json-types/compose';

import {
  type CancelOptions,
  type Docker,
  ImageInUseError,
} from '@zukhruf/docker';

import {
  type ResolvedBuild,
  type ResolvedModel,
  buildWith,
  builtImage,
  mapEntries,
} from './model.ts';

/** On each kept image. Its value is the name of the `ComposeStack`. */
const KEPT_LABEL = 'dev.zukhruf.compose-stack.kept';

/** A name of a stack has no dot, so no two pairs of name and service give one tag. */
function keptImage(name: string, service: string): string {
  return `compose-stack-kept:${name}.${service}`;
}

/** The model that builds the kept image of each built service (ADR 0007). */
export function keptModel(model: ResolvedModel, name: string): Compose {
  return {
    ...model,
    services: mapEntries(model.services, (service, key) =>
      service.build === undefined
        ? service
        : {
            ...service,
            image: keptImage(name, key),
            build: buildWith(fromCache(service.build), { [KEPT_LABEL]: name }),
          },
    ),
  };
}

/** Without what runs a step again that the stack's own build has just run. `pull` stays: without it an older base image on the engine gives other layers. */
function fromCache({
  no_cache: _noCache,
  no_cache_filter: _noCacheFilter,
  ...build
}: ResolvedBuild): ResolvedBuild {
  return build;
}

/** The built services with no kept image, or with one whose layers are not those of the image under `tag`. */
export async function servicesToKeep(
  docker: Docker,
  model: ResolvedModel,
  { name, tag, ...cancel }: CancelOptions & { name: string; tag: string },
): Promise<string[]> {
  const services = await Promise.all(
    Object.entries(model.services).map(async ([service, { build }]) => {
      if (build === undefined) return [];
      const [own, kept] = await Promise.all([
        docker.images.inspect(builtImage(tag, service), cancel),
        docker.images.inspect(keptImage(name, service), cancel),
      ]);
      return kept !== undefined &&
        isDeepStrictEqual(own?.RootFS?.Layers, kept.RootFS?.Layers)
        ? []
        : [service];
    }),
  );
  return services.flat();
}

/** Removes the kept images whose tag moved on. The containerd image store does it itself, and the classic one leaves them without a tag. */
export async function removeReplacedImages(
  docker: Docker,
  cancel: CancelOptions,
): Promise<void> {
  const replaced = await docker.images.list({
    filters: { dangling: ['true'], label: [KEPT_LABEL] },
    ...cancel,
  });
  for (const { Id } of replaced)
    try {
      await docker.images.remove(Id, cancel);
    } catch (error) {
      if (!(error instanceof ImageInUseError)) throw error;
    }
}
