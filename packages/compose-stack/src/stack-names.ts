import { INGRESS } from './ingress.ts';

/** Refuses a name that two things of the stack would have. The DNS of the engine reads `API` as `api`, so this does too. */
export function refuseTakenNames(
  services: readonly string[],
  containers: readonly string[],
): void {
  const ingress = services.find((name) => name.toLowerCase() === INGRESS);
  if (ingress !== undefined)
    throw new TypeError(
      `The Compose files have a service ${JSON.stringify(ingress)}, but that name is the stack's own. Rename the service.`,
    );
  const taken = new Map<string, string>([
    ...services.map((name): [string, string] => [
      name.toLowerCase(),
      'is a service of the Compose files',
    ]),
    [INGRESS, "is the stack's own"],
  ]);
  for (const name of containers) {
    const why = taken.get(name.toLowerCase());
    if (why !== undefined)
      throw new TypeError(
        `\`containers\` has the name ${JSON.stringify(name)}, but that name ${why}. Give the container another name.`,
      );
    taken.set(name.toLowerCase(), 'is already in `containers`');
  }
}
