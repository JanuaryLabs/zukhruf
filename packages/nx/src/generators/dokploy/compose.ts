import { isDeepStrictEqual } from 'node:util';

import type { Tree } from '@nx/devkit';

import {
  ComposeFileError,
  addComposeNetworks,
  addToComposeServices,
  asRecord,
  composePath,
  readComposeServices,
} from '../compose.ts';
import {
  builtDockerfile,
  isWrittenService,
  pulledPart,
} from '../node-app/image/compose-service.ts';
import { infraRoot } from './files.ts';
import type { Stack } from './generator.ts';

const traefikNetwork = '${TRAEFIK_NETWORK:-${COMPOSE_PROJECT_NAME}_traefik}';

const networks = {
  traefik: {
    // A variable of its own: Compose refuses an empty value here.
    external: '${TRAEFIK_NETWORK_EXTERNAL:-false}',
    name: traefikNetwork,
  },
};

/** The keys that let the Traefik of Dokploy serve the app on its public host. */
function routeKeys({ name, app }: Stack) {
  // With no default, each command of a laptop warns that PUBLIC_HOST is not set.
  const rule = 'Host(`${PUBLIC_HOST:-}`)';
  const web = `traefik.http.routers.${name}-web`;
  const websecure = `traefik.http.routers.${name}-websecure`;
  return {
    networks: ['default', 'traefik'],
    labels: [
      'traefik.enable=true',
      `traefik.docker.network=${traefikNetwork}`,
      `${web}.rule=${rule}`,
      `${web}.entrypoints=web`,
      `${web}.middlewares=redirect-to-https@file`,
      `${web}.service=${name}`,
      `${websecure}.rule=${rule}`,
      `${websecure}.entrypoints=websecure`,
      `${websecure}.tls.certresolver=letsencrypt`,
      `${websecure}.service=${name}`,
      `traefik.http.services.${name}.loadbalancer.server.port=${app.port}`,
    ],
  };
}

/** The service of another app that has the routers of this stack: Traefik serves neither of two routers with one name. */
function otherWithRouters(
  services: Record<string, unknown>,
  { name, app }: Stack,
): string | undefined {
  const own = [app.name, `${app.name}-build`, pulledPart(app.name)];
  return Object.keys(services).find((service) => {
    const labels = JSON.stringify(
      asRecord(services[service])?.['labels'] ?? [],
    );
    return (
      !own.includes(service) &&
      ['web', 'websecure'].some((router) =>
        labels.includes(`traefik.http.routers.${name}-${router}.`),
      )
    );
  });
}

/** Whether a service has a CONNECTION_STRING with a value: a bare name takes the one of the env file. */
function hasOwnUrl(service: unknown): boolean {
  const environment = asRecord(service)?.['environment'];
  return Array.isArray(environment)
    ? environment.some((entry) => /^CONNECTION_STRING=./.test(String(entry)))
    : Boolean(asRecord(environment)?.['CONNECTION_STRING']);
}

/** Whether the service of the app waits for the service database. */
export function needsDatabase(tree: Tree, app: string): boolean {
  const { depends_on } = asRecord(readComposeServices(tree)[app]) ?? {};
  return asRecord(depends_on)?.['database'] !== undefined;
}

/** Gives the service that production runs its route. Stops when compose.yml does not run what production needs. */
export function addRoute(tree: Tree, stack: Stack): void {
  const { app, database } = stack;
  const services = readComposeServices(tree);
  const part = pulledPart(app.name);
  const pulled = asRecord(services[part]);
  if (
    pulled === undefined ||
    !isWrittenService(tree, { projectRoot: app.root, name: app.name })
  ) {
    throw new ComposeFileError(
      `${composePath} has no service ${app.name} with the part ${part}, as node-app writes it for ${app.root}, so production has nothing to run. Run @zukhruf/nx:node-app ${app.root} first. It keeps a service ${app.name} that is there, so give one of your own another name before.`,
    );
  }
  const waitsFor = asRecord(asRecord(services[app.name])?.['depends_on']);
  if (
    database !== undefined &&
    (waitsFor?.['migrate'] === undefined ||
      builtDockerfile(services, 'migrate') !==
        `${database.root}/Dockerfile.migration`)
  ) {
    throw new ComposeFileError(
      `The service ${app.name} of ${composePath} does not wait for a service migrate that builds ${database.root}/Dockerfile.migration, as prisma writes it. Run @zukhruf/nx:prisma ${database.root} --backend ${app.root} first.`,
    );
  }
  const withoutUrl = [app.name, 'migrate'].find(
    (service) =>
      database !== undefined && !hasOwnUrl(services[pulledPart(service)]),
  );
  if (withoutUrl !== undefined) {
    throw new ComposeFileError(
      `The service ${pulledPart(withoutUrl)} in ${composePath} has no environment.CONNECTION_STRING with a value of its own, and the env of production has none, so the service would start with no URL. Give it the one of ${withoutUrl}-build, then run @zukhruf/nx:dokploy again.`,
    );
  }
  const other = otherWithRouters(services, stack);
  if (other !== undefined) {
    throw new ComposeFileError(
      `The service ${other} in ${composePath} already has the Traefik routers of the stack ${stack.name}, and one stack has one public app. To make ${app.name} the public one, delete the labels of ${other}, and ${infraRoot}/src/environments/production/main.tf and .github/workflows/deploy.yml, which name the first app, then run @zukhruf/nx:dokploy again.`,
    );
  }

  const keys = routeKeys(stack);
  const own = Object.entries(keys)
    .filter(
      ([key, value]) =>
        pulled[key] !== undefined && !isDeepStrictEqual(pulled[key], value),
    )
    .map(([key]) => key);
  if (own.length > 0) {
    throw new ComposeFileError(
      `The ${own.join(' and ')} of the service ${part} in ${composePath} are not the ones that dokploy writes. Delete those that an earlier run wrote, with another --name or port, move only your own to the service ${app.name}, where Compose adds them to those of the part, and run @zukhruf/nx:dokploy again.`,
    );
  }
  if (
    !addToComposeServices(tree, { [part]: keys }) ||
    !addComposeNetworks(tree, networks)
  ) {
    throw new ComposeFileError(
      `${composePath} has no place for the networks and labels of ${part}, for example because it has an anchor or a merge key there. Write them by hand, then run @zukhruf/nx:dokploy again: ${JSON.stringify({ services: { [part]: keys }, networks })}`,
    );
  }
}
