import {
  type CancelOptions,
  type Container,
  ContainerNotFoundError,
  type Docker,
  type Network,
} from '@zukhruf/docker';

/** A container outside the stack, and each name that the services get for it. */
export interface JoinedContainer {
  readonly container: Container;
  readonly names: readonly string[];
}

/** One entry for each container, because the engine refuses a second connect of one container to a network. */
export async function findContainers(
  docker: Docker,
  containers: Readonly<Record<string, string>>,
  cancel: CancelOptions,
): Promise<JoinedContainer[]> {
  const found = await Promise.all(
    Object.entries(containers).map(async ([name, id]) => {
      const container = await docker.containers.find(id, cancel);
      if (container === undefined)
        throw new Error(
          `The engine has no container ${JSON.stringify(id)}, which \`containers\` gives the name ${JSON.stringify(name)}.`,
        );
      return { container, name };
    }),
  );
  const joined = new Map<string, JoinedContainer>();
  for (const { container, name } of found) {
    const names = joined.get(container.id)?.names ?? [];
    joined.set(container.id, { container, names: [...names, name] });
  }
  return [...joined.values()];
}

/** Puts the container on the network under its names. The disposal takes it off. */
export async function join(
  network: Network,
  { container, names }: JoinedContainer,
): Promise<AsyncDisposable> {
  // No signal: a connect that an abort cuts can still land, and then nothing would take the container off.
  await network.connect(container, { Aliases: [...names] });
  return {
    async [Symbol.asyncDispose]() {
      try {
        await network.disconnect(container, { force: true });
      } catch (error) {
        // Its caller removed it, so it is off the network.
        if (!(error instanceof ContainerNotFoundError)) throw error;
      }
    },
  };
}
