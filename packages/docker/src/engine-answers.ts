import type {
  ContainerInspectResponse,
  ContainerStatsResponse,
  ContainerSummary,
  ContainerWaitResponse,
  ExecInspectResponse,
  ImageDeleteResponseItem,
  ImageInspect,
  ImageSummary,
  NetworkInspect,
  NetworkSummary,
  SystemInfo,
  VolumeInspect,
  VolumeListResponse,
} from './engine-api.ts';

/**
 * Tells whether the JSON body of an answer is what a call reads. It checks
 * the fields that this package reads, not each field of the reference: a
 * caller gets the other ones as the engine sent them. An optional field can
 * also be null, because Go writes a nil slice or map so.
 */
export interface AnswerGuard<Answer> {
  (body: unknown): body is Answer;
  /** What the engine should have sent, for the error of an answer that the guard refuses. */
  readonly expected: string;
}

function answerGuard<Answer>(
  expected: string,
  accepts: (body: unknown) => body is Answer,
): AnswerGuard<Answer> {
  return Object.assign(accepts, { expected });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

function isAbsentOr(
  value: unknown,
  accepts: (value: unknown) => boolean,
): boolean {
  return value === undefined || value === null || accepts(value);
}

function isListWith(
  value: unknown,
  accepts: (item: unknown) => boolean,
): boolean {
  return Array.isArray(value) && value.every(accepts);
}

function hasId(body: unknown): body is { Id: string } {
  return isRecord(body) && isString(body['Id']);
}

function isVolumeBody(body: unknown): body is VolumeInspect {
  return (
    isRecord(body) &&
    isString(body['Name']) &&
    isAbsentOr(body['Labels'], isRecord)
  );
}

function isNetworkBody(body: unknown): body is NetworkSummary {
  return isRecord(body) && isString(body['Id']) && isString(body['Name']);
}

function isState(state: unknown): boolean {
  return (
    isRecord(state) &&
    isAbsentOr(state['Status'], isString) &&
    isAbsentOr(state['Running'], isBoolean) &&
    isAbsentOr(state['Paused'], isBoolean)
  );
}

function isMount(mount: unknown): boolean {
  return (
    isRecord(mount) &&
    isAbsentOr(mount['Destination'], isString) &&
    isAbsentOr(mount['RW'], isBoolean)
  );
}

function isHostConfig(config: unknown): boolean {
  return (
    isRecord(config) &&
    isAbsentOr(config['NetworkMode'], isString) &&
    isAbsentOr(config['ReadonlyRootfs'], isBoolean)
  );
}

function isNetworkSettings(settings: unknown): boolean {
  return (
    isRecord(settings) &&
    isAbsentOr(settings['Ports'], isRecord) &&
    isAbsentOr(settings['Networks'], isRecord)
  );
}

/** The answer of a create, a commit or the create of an exec, of which the package reads the ID only. */
export const isCreated = answerGuard('the `Id` of what it created', hasId);

export const isContainerInspect = answerGuard(
  'a container',
  (body): body is ContainerInspectResponse =>
    isRecord(body) &&
    isString(body['Id']) &&
    isAbsentOr(body['State'], isState) &&
    isAbsentOr(body['Mounts'], (mounts) => isListWith(mounts, isMount)) &&
    isAbsentOr(body['HostConfig'], isHostConfig) &&
    isAbsentOr(body['NetworkSettings'], isNetworkSettings) &&
    isAbsentOr(
      body['Config'],
      (config) => isRecord(config) && isAbsentOr(config['Tty'], isBoolean),
    ),
);

export const isContainerList = answerGuard(
  'a list of containers',
  (body): body is ContainerSummary[] => isListWith(body, hasId),
);

export const isContainerStats = answerGuard(
  'the `cpu_stats.cpu_usage.total_usage` of a container',
  (body): body is ContainerStatsResponse =>
    isRecord(body) &&
    isRecord(body['cpu_stats']) &&
    isRecord(body['cpu_stats']['cpu_usage']) &&
    typeof body['cpu_stats']['cpu_usage']['total_usage'] === 'number',
);

export const isContainerWait = answerGuard(
  'the `StatusCode` of a container',
  (body): body is ContainerWaitResponse =>
    isRecord(body) && typeof body['StatusCode'] === 'number',
);

/** `Pid` can be absent: the package reads it only to know an exec that Moby refused in its output. */
export const isExecInspect = answerGuard(
  'an exec with `Running` and `ExitCode`',
  (body): body is ExecInspectResponse =>
    isRecord(body) &&
    isBoolean(body['Running']) &&
    (body['ExitCode'] === null || typeof body['ExitCode'] === 'number') &&
    isAbsentOr(body['Pid'], (pid) => typeof pid === 'number'),
);

export const isImageInspect = answerGuard(
  'an image',
  (body): body is ImageInspect => hasId(body),
);

export const isImageList = answerGuard(
  'a list of images',
  (body): body is ImageSummary[] => isListWith(body, hasId),
);

export const isImagePrune = answerGuard(
  '`ImagesDeleted` and `SpaceReclaimed`',
  (
    body,
  ): body is {
    ImagesDeleted: ImageDeleteResponseItem[] | null;
    SpaceReclaimed: number;
  } =>
    isRecord(body) &&
    isAbsentOr(body['ImagesDeleted'], (items) => isListWith(items, isRecord)) &&
    typeof body['SpaceReclaimed'] === 'number',
);

export const isNetworkInspect = answerGuard(
  'a network',
  (body): body is NetworkInspect =>
    isRecord(body) &&
    isNetworkBody(body) &&
    isAbsentOr(body['Containers'], isRecord),
);

export const isNetworkList = answerGuard(
  'a list of networks',
  (body): body is NetworkSummary[] => isListWith(body, isNetworkBody),
);

export const isNetworkPrune = answerGuard(
  '`NetworksDeleted`',
  (body): body is { NetworksDeleted: string[] | null } =>
    isRecord(body) &&
    isAbsentOr(body['NetworksDeleted'], (names) => isListWith(names, isString)),
);

export const isSystemInfo = answerGuard(
  'an object about the engine',
  (body): body is SystemInfo => isRecord(body),
);

export const isVolume = answerGuard('a volume', isVolumeBody);

export const isVolumeList = answerGuard(
  'the list `Volumes`',
  (body): body is VolumeListResponse =>
    isRecord(body) &&
    isAbsentOr(body['Volumes'], (volumes) => isListWith(volumes, isVolumeBody)),
);
