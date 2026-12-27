import type { Compose, Service, Volume } from '@json-types/compose';

export const STACK_NETWORK = 'stack';

type Labels = Readonly<Record<string, string>>;

interface Labelled {
  readonly labels?: Labels;
}

export type ResolvedBuild = Exclude<NonNullable<Service['build']>, string> &
  Labelled;

interface ResolvedPort {
  readonly target: number;
  readonly protocol: string;
}

type ResolvedDependencies = Exclude<
  NonNullable<Service['depends_on']>,
  readonly string[]
>;

type ResolvedService = Omit<Service, 'depends_on'> &
  Labelled & {
    readonly depends_on?: ResolvedDependencies;
    readonly build?: ResolvedBuild;
    readonly ports?: readonly ResolvedPort[];
  };

type ResolvedVolume = NonNullable<Volume> &
  Labelled & { readonly external?: boolean };

/** The model of `docker compose config --format json`, which writes each short form out. */
export type ResolvedModel = Compose & {
  readonly services: Readonly<Record<string, ResolvedService>>;
  readonly volumes?: Readonly<Record<string, ResolvedVolume>>;
};

/** Checks that the model has services, each one an object. Compose checked the rest against its schema before it wrote the model. */
export function isResolvedModel(model: unknown): model is ResolvedModel {
  return (
    isObject(model) &&
    'services' in model &&
    isObject(model.services) &&
    Object.values(model.services).every(isObject)
  );
}

/** Compose 5.6.1 leaves out a service whose profile is off but keeps each `depends_on` that names it, and then refuses that model. */
export function withoutAbsentDependencies(model: ResolvedModel): ResolvedModel {
  return {
    ...model,
    services: mapEntries(model.services, (service) => {
      if (service.depends_on === undefined) return service;
      const present = Object.entries(service.depends_on).filter(
        ([name, { required }]) =>
          required !== false || Object.hasOwn(model.services, name),
      );
      return { ...service, depends_on: Object.fromEntries(present) };
    }),
  };
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

/** The container ports that the files publish with tcp, by service (ADR 0005). The names are in lower case, because a URL gives its host so and the DNS of the engine does not regard case. */
export type PublishedPorts = ReadonlyMap<
  string,
  readonly [number, ...number[]]
>;

export function publishedPorts(model: ResolvedModel): PublishedPorts {
  return new Map(
    Object.entries(model.services).flatMap(([name, service]) => {
      const ports: readonly ResolvedPort[] = service.ports ?? [];
      const [first, ...rest] = new Set(
        ports
          .filter(({ protocol }) => protocol === 'tcp')
          .map(({ target }) => target),
      );
      return first === undefined
        ? []
        : [[name.toLowerCase(), [first, ...rest]] as const];
    }),
  );
}

export function hasBuild(model: ResolvedModel): boolean {
  return Object.values(model.services).some(({ build }) => build !== undefined);
}

/** The model to build. Each image gets only a tag that starts with `tag`, because another one could be a tag that someone else uses. */
export function buildModel(
  model: ResolvedModel,
  { tag, labels }: { tag: string; labels: Labels },
): Compose {
  return {
    ...model,
    services: mapEntries(model.services, (service, name) => {
      if (service.build === undefined) return service;
      return {
        ...service,
        image: builtImage(tag, name),
        build: buildWith(service.build, labels),
      };
    }),
  };
}

/** The build of a service with `labels`, and with no tag of the files. */
export function buildWith(
  { tags: _tags, ...build }: ResolvedBuild,
  labels: Labels,
): ResolvedBuild {
  return { ...build, labels: withLabels(build, labels) };
}

/** The model to run (ADR 0003), whose network has no subnet yet. */
export function stackModel(
  model: ResolvedModel,
  { project, tag, labels }: { project: string; tag: string; labels: Labels },
): Compose {
  // A service can run the image that another one builds, by its name.
  const built = new Map(
    Object.entries(model.services).flatMap(([name, { build, image }]) =>
      build === undefined || image === undefined
        ? []
        : [[image, builtImage(tag, name)]],
    ),
  );
  return {
    ...model,
    name: project,
    services: mapEntries(model.services, (service, name) => {
      const {
        build,
        ports: _ports,
        container_name: _containerName,
        // It could send the output to a log server of the app, or keep none.
        logging: _logging,
        ...kept
      } = service;
      const image =
        build === undefined
          ? built.get(service.image ?? '')
          : builtImage(tag, name);
      return {
        ...kept,
        ...(image !== undefined && { image, pull_policy: 'never' }),
        labels: withLabels(service, labels),
        networks: { [STACK_NETWORK]: null },
      };
    }),
    networks: {
      [STACK_NETWORK]: {
        internal: true,
        labels: { ...labels },
      },
    },
    volumes: mapEntries(model.volumes ?? {}, (volume) => {
      if (volume.external === true) return volume;
      // A name in the files is one volume for all stacks, and `down` removes it.
      const { name: _name, ...kept } = volume;
      return { ...kept, labels: withLabels(volume, labels) };
    }),
  };
}

export function withSubnet(stack: Compose, subnet: string): Compose {
  return {
    ...stack,
    networks: {
      ...stack.networks,
      [STACK_NETWORK]: {
        ...stack.networks?.[STACK_NETWORK],
        ipam: { config: [{ subnet }] },
      },
    },
  };
}

export function builtImage(tag: string, service: string): string {
  return `${tag}-${service}`;
}

function withLabels(
  { labels }: Labelled,
  owner: Labels,
): Record<string, string> {
  return { ...labels, ...owner };
}

export function mapEntries<From, To>(
  record: Readonly<Record<string, From>>,
  map: (value: From, key: string) => To,
): Record<string, To> {
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key, map(value, key)]),
  );
}
