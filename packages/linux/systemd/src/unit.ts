import { type WithoutSpecifiers, assignments } from './assignment.ts';
import type * as Keys from './directives.generated.ts';
import type {
  JobMode,
  Kind,
  SECTIONS,
  UnitProperty,
  UnitRelation,
} from './directives.generated.ts';
import {
  type ProgramError,
  ProgramFailedError,
  UnitMaskedError,
  UnitNotFoundError,
  UnitRefusedError,
  isAnswer,
} from './errors.ts';
import type {
  Connection,
  Manager,
  OwnConnection,
  StopOptions,
  SystemConnection,
} from './manager.ts';
import {
  type AbsolutePath,
  UNIT_TYPES,
  type UnitName,
  type UnitType,
  isUnitName,
} from './names.ts';
import type { CancelOptions } from './program.ts';
import {
  type Loaded,
  type NotLoaded,
  STATE_PROPERTIES,
  loaded,
  notLoaded,
} from './states.ts';
import type { RuntimeOptions } from './unit-files.ts';
import type {
  NftSet,
  Percent,
  ProcessSignal,
  RealtimeSignal,
} from './values.ts';

/** "--job-mode=triggering is only valid for stop." */
export type StartJobMode = Exclude<JobMode, 'triggering'>;
/** "Isolate is only valid for start", and so is `restart-dependencies`. */
export type StopJobMode = Exclude<JobMode, 'isolate' | 'restart-dependencies'>;
/** For `restart` and the reloads: the modes that belong to no verb alone. */
export type RestartJobMode = StartJobMode & StopJobMode;

/** The options of systemctl(1) for a call that queues a job. One that is absent is not passed. */
export type JobOptions = CancelOptions & {
  /** `--job-mode`. Absent: systemctl's own mode, `replace`. */
  jobMode?: JobMode;
} & (
    | { noBlock?: never; wait?: never }
    /** Resolves when the job is in the queue. */
    | { noBlock: true; wait?: never }
    /** Resolves when the unit has stopped again, and rejects when it failed. For `start` and `restart`. */
    | { noBlock?: never; wait: true }
  );

export type KillWait = CancelOptions & {
  /** `--wait`: resolves when the unit has stopped, however it ended. */
  wait?: true;
};

/** `--kill-value`: systemd takes one only with a realtime signal. With `all` too, only the main and the control process get it. */
export type SignalValue<G extends ProcessSignal> = [G] extends [RealtimeSignal]
  ? number
  : never;

/** For a service. `whom` is `--kill-whom`. Absent: systemctl's own choice, `all`. */
export type KillOptions<G extends ProcessSignal> = KillWait &
  (
    | {
        whom?: 'main' | 'control' | 'all';
        subgroup?: never;
        value?: SignalValue<G>;
      }
    /** With a value, systemd refuses a subgroup, and sends nothing to a cgroup, with exit code 0. */
    | { whom: 'cgroup'; subgroup?: AbsolutePath; value?: never }
  );

/** For a socket, a mount and a swap: "socket units have no main processes". A subgroup needs `Delegate=`, which systemd has for services and scopes only. */
export type ControlKillOptions<G extends ProcessSignal> = KillWait &
  (
    | {
        whom?: 'control' | 'all';
        subgroup?: never;
        value?: SignalValue<G>;
      }
    | { whom: 'cgroup'; subgroup?: never; value?: never }
  );

/** For a scope: "scope units have no main processes", and no control processes. With a value, systemd sends nothing, with exit code 0. */
export type ScopeKillOptions = KillWait & { value?: never } & (
    | { whom?: 'all'; subgroup?: never }
    | { whom: 'cgroup'; subgroup?: AbsolutePath }
  );

/** For a slice: as for a scope, and with no subgroup. */
export type SliceKillOptions = KillWait & {
  whom?: 'all' | 'cgroup';
  subgroup?: never;
  value?: never;
};

export type CleanResource =
  'configuration' | 'state' | 'cache' | 'logs' | 'runtime' | 'fdstore' | 'all';

/** What `set-property` changes on a unit of each type. For a swap, an automount, a target, a path, a timer and a device systemctl takes nothing else: "Unknown assignment: MemoryMax=64M". */
export type LiveUnitProperties = Live<
  Pick<Keys.UnitKeys<'any'>, 'Description'>
> & {
  /** For `Manager.enqueueMarked()`. One marker replaces the others; `+` adds one and `-` takes one away. systemd 263 keeps one of those that you add, such as `needs-restart` of `needs-restart` and `needs-reload`. */
  Markers?: Marker | readonly [SignedMarker, ...SignedMarker[]];
};

/**
 * What `set-property` changes on a unit that is loaded, now and for its next starts. A list adds to the one of the unit, and `reset` first empties it. Of any other key, `reset` gives systemd's own value again; for `TasksMax` that is `infinity`, and for `MemoryLow` and `MemoryMin` 0.
 *
 * systemd 259 refuses `CPUSetPartition`, `BindNetworkInterface` and `OOMRules`.
 *
 * systemd keeps the values in drop-ins, reads them again at a reload, and then the last file wins:
 *
 * - a value of a call without `runtime` comes back in place of a later one with it;
 * - a drop-in of the unit whose name comes after `50-` wins.
 *
 * `UnitFiles.revert()` removes the files.
 */
export type LiveProperties<C extends Connection = Connection> =
  LiveUnitProperties &
    Live<Omit<Keys.ResourceControlKeys, RefusedKey | keyof LiveInterfaces>> &
    ([C] extends [SystemConnection] ? Live<SystemKeys> : unknown);

/** systemctl takes this key for a service, a socket and a mount only. For a slice and a scope: "Unknown assignment: RestrictNetworkInterfaces=eth0". */
export type LiveInterfaces = Live<
  Pick<Keys.ResourceControlKeys, 'RestrictNetworkInterfaces'>
>;

/** systemd refuses these for any other unit type: "Cannot set ManagedOOMSwap for this unit type". */
export type LiveManagedOOM = Live<Keys.ManagedOOMKeys>;

/** systemd 259 knows only the first two. */
export type Marker =
  'needs-restart' | 'needs-reload' | 'needs-start' | 'needs-stop';
export type SignedMarker = `${'+' | '-'}${Marker}`;

/** Keys that only the system manager obeys. */
type SystemKeys = Omit<Keys.SystemResourceControlKeys, 'NFTSet'> & {
  /** One set in a call: systemd keeps only the last one of a call, and of several calls, in its drop-in. */
  NFTSet?: readonly [NftSet];
};

type OneOf<T, K extends T> = K;

/** "Cannot set property Slice, or unknown property", and "Unknown assignment: StartupMemoryLow=1M". */
type RefusedKey = OneOf<
  keyof Keys.ResourceControlKeys,
  | 'BPFProgram'
  | 'CoredumpReceive'
  | 'IPEgressFilterPath'
  | 'IPIngressFilterPath'
  | 'Slice'
  | `StartupMemory${'High' | 'Low' | 'Max' | 'SwapMax' | 'ZSwapMax'}`
  | `${'CPU' | 'IO' | 'Memory'}Pressure${'ThresholdSec' | 'Watch'}`
>;

/** "Failed to parse IOAccounting= value ''", and "Invalid argument". */
type KeptKind = OneOf<
  Kind,
  | 'bool'
  | 'device_policy'
  | 'managed_oom_mem_pressure_limit'
  | 'managed_oom_mode'
  | 'managed_oom_preference'
>;
type SliceKinds = (typeof SECTIONS)['Slice'];
type KeptKey = {
  [K in keyof SliceKinds]: SliceKinds[K] extends KeptKind ? K : never;
}[keyof SliceKinds];

/** systemd writes a percentage of a `Memory…` key and of `TasksMax` into a file of its own, `50-MemoryMaxScale.conf`, which it reads after the one of a number. So after `MemoryMax=50%` and then `MemoryMax=64M`, a unit has 50% again at the next reload, and systemd 263 and 259 do not say so. */
type LiveValue<K, V> = K extends `Memory${string}` | 'TasksMax'
  ? Exclude<V, Percent>
  : V;

type Live<S> = {
  [K in keyof S]?:
    | WithoutSpecifiers<LiveValue<K, S[K]>>
    | (K extends KeptKey
        ? never
        : {
            readonly reset: true;
            readonly then?: WithoutSpecifiers<
              LiveValue<K, Exclude<S[K], undefined>>
            >;
          });
};

/** The unit types that systemctl takes a limit for. */
const LIVE_SECTIONS = [
  'Mount',
  'Scope',
  'Service',
  'Slice',
  'Socket',
] as const satisfies readonly (keyof typeof SECTIONS)[];

/**
 * What a verb needs of the unit, which says what its failure can mean.
 * `definition`: a unit that is not found, masked or refused is why it failed.
 * `memory`: the verb is for what runs, also with no file, so only a unit that is not there is why it failed.
 * `nothing`: a unit that is not there is never why it failed.
 */
const NEEDS = {
  start: 'definition',
  restart: 'definition',
  'try-restart': 'definition',
  'reload-or-restart': 'definition',
  'try-reload-or-restart': 'definition',
  reload: 'definition',
  isolate: 'definition',
  clean: 'definition',
  bind: 'definition',
  'mount-image': 'definition',
  cat: 'definition',
  'set-property': 'definition',
  freeze: 'definition',
  thaw: 'definition',
  stop: 'memory',
  kill: 'memory',
  'reset-failed': 'memory',
  'service-log-level': 'memory',
  'service-log-target': 'memory',
  wait: 'nothing',
} as const satisfies Record<string, 'definition' | 'memory' | 'nothing'>;

/** What the state of a unit type has of its own: its words for `subState`, and each property that `Loaded` does not have. The function that a handle gives to `readState()` names it as its return type, because TypeScript refuses an extra property of a literal only there. */
export type OwnState<S extends Loaded> = Omit<
  S,
  Exclude<keyof Loaded, 'subState'>
>;

/** What is true of each unit, also of one that nobody can start. A handle: it holds no state. The package exports the type only. */
export abstract class UnitView<
  N extends UnitName,
  S extends Loaded,
  P extends string,
  C extends Connection = Connection,
> {
  readonly manager: Manager<C>;
  readonly name: N;

  constructor(manager: Manager<C>, name: N) {
    if (!isLoadableName(name))
      throw new RangeError(
        `${JSON.stringify(name)} is not the name of a unit. A template is a file, and only its instances are units`,
      );
    this.manager = manager;
    this.name = name;
  }

  abstract state(options?: CancelOptions): Promise<NotLoaded | S>;

  /** `show -p`: the properties of org.freedesktop.systemd1(5), as systemd prints them. '' when one has no value, when it is an empty list, and when the systemd does not know the name: systemctl prints no line for the last two, so nothing tells them apart. `[unprintable]` for a text with a newline, such as the `Where` of a mount. One that systemd prints on more than one line, such as `ExecStart`, has a newline between them. A line of a value that begins with `<name>=`, for a name in the call, is read as that property: when a value can have such a line, ask for one name in each call. */
  async show<K extends P>(
    names: readonly [K, ...K[]],
    options?: CancelOptions,
  ): Promise<Readonly<Record<K, string>>> {
    return this.properties(names, options, []);
  }

  /** The units on the other side of a dependency, such as `WantedBy`. */
  async related(
    relation: UnitRelation,
    options?: CancelOptions,
  ): Promise<readonly UnitName[]> {
    const { [relation]: printed } = await this.properties(
      [relation],
      options,
      [],
    );
    // systemctl puts a name with a `\` in double quotes, and doubles the `\`.
    return Array.from(printed.matchAll(/"(?:[^"\\]|\\.)*"|\S+/g), ([word]) => {
      const name = word.startsWith('"')
        ? word.slice(1, -1).replaceAll(/\\(.)/g, '$1')
        : word;
      if (isUnitName(name)) return name;
      throw new Error(
        `systemctl show gave a word in ${relation} that is not the name of a unit`,
      );
    });
  }

  /** `cat`: the unit file and its drop-ins, as the disk has them. Only over a connection with no transport, because systemctl reads the files of this machine itself: "Cannot remotely cat units." */
  async cat(
    this: UnitView<N, S, P, OwnConnection>,
    options?: CancelOptions,
  ): Promise<string> {
    return this.run('cat', options, [], []);
  }

  /** `set-property`: changes the description and the markers of the unit, and sets all of the call or nothing. systemctl takes both for each unit type, also for a device that is not there. A limit is for the handle of a type that has limits. That of a swap goes in its unit file, that of a timer or a path in the unit that it starts, and that of an automount in its mount. A limit that a variable of a wider type brings along compiles, and is a RangeError. */
  async setProperties(
    { Markers, ...keys }: LiveUnitProperties,
    options?: RuntimeOptions,
  ): Promise<void> {
    await this.run('set-property', options, runtimeFlags(options), [
      ...assignments('Unit', keys),
      ...markerAssignments(Markers),
    ]);
  }

  /** Runs a verb on this unit and gives its stdout. */
  protected async run(
    verb: keyof typeof NEEDS,
    options: CancelOptions | undefined,
    flags: readonly string[],
    operands: readonly string[],
  ): Promise<string> {
    try {
      return await this.manager.systemctl(
        [verb, ...flags, '--', this.name, ...operands],
        options,
      );
    } catch (error) {
      if (!(error instanceof ProgramFailedError) || isAnswer(error))
        throw error;
      throw await this.#reason(error, NEEDS[verb], options);
    }
  }

  /** `kill`, for each unit type with processes. The type says which options systemd takes. */
  protected async sendSignal(
    processSignal: ProcessSignal,
    options: SignalOptions | undefined,
  ): Promise<void> {
    await answered(
      this.run('kill', options, killFlags(processSignal, options), []),
    );
  }

  /** For a service, a scope and a slice: systemd refuses each other unit type. */
  protected async setFreezer(
    verb: 'freeze' | 'thaw',
    options: CancelOptions | undefined,
  ): Promise<void> {
    await this.run(verb, options, [], []);
  }

  /** `set-property`, for each unit type with limits. The type says which keys systemd takes. */
  protected async setLive(
    {
      Description,
      Markers,
      ...keys
    }: LiveProperties & LiveInterfaces & LiveManagedOOM,
    options: RuntimeOptions | undefined,
  ): Promise<void> {
    const section = LIVE_SECTIONS.find((name) =>
      this.name.endsWith(`.${name.toLowerCase()}`),
    );
    if (section === undefined)
      throw new RangeError(`systemctl takes no limit for ${this.name}`);
    await this.run('set-property', options, runtimeFlags(options), [
      ...(Description === undefined
        ? []
        : assignments('Unit', { Description })),
      ...assignments(section, keys),
      ...markerAssignments(Markers),
    ]);
  }

  /** The error that says what is wrong with the unit, or the failure itself. It asks the manager, because one exit code has many causes. */
  async #reason(
    failure: ProgramFailedError,
    needs: (typeof NEEDS)[keyof typeof NEEDS],
    options: CancelOptions | undefined,
  ): Promise<ProgramError> {
    if (needs === 'nothing') return failure;
    const unit = notLoaded(
      await this.properties(STATE_PROPERTIES, options, []),
    );
    if (unit === undefined) return failure;
    if (needs === 'memory')
      return unit.loadState === 'not-found' && unit.activeState === 'inactive'
        ? new UnitNotFoundError(failure, this.name)
        : failure;
    return notLoadedError(failure, this.name, unit);
  }

  /** As `show()`, with flags of systemctl, for the state of a unit type. */
  protected async properties<K extends string>(
    names: readonly K[],
    options: CancelOptions | undefined,
    flags: readonly string[],
  ): Promise<Readonly<Record<K, string>>> {
    const printed = await this.#print(names, options, flags);
    // systemctl prints no line for an empty list, such as TimersMonotonic.
    const facts = Object.fromEntries(
      names.map((name) => [name, printed.get(name) ?? '']),
    );
    if (!hasEach(facts, names))
      throw new Error(`systemctl show gave not each of ${names.join(', ')}`);
    return facts;
  }

  /** What `state()` of a unit type gives: the unit with no usable definition, or else what is true of each unit and what `own` reads of its type. */
  protected async readState<K extends string>(
    names: readonly K[],
    options: CancelOptions | undefined,
    flags: readonly string[],
    own: (
      facts: Readonly<Record<K | (typeof STATE_PROPERTIES)[number], string>>,
    ) => OwnState<S>,
  ): Promise<NotLoaded | (Loaded & OwnState<S>)> {
    const facts = await this.properties(
      [...STATE_PROPERTIES, ...names],
      options,
      flags,
    );
    return notLoaded(facts) ?? { ...loaded(facts), ...own(facts) };
  }

  async #print(
    names: readonly string[],
    options: CancelOptions | undefined,
    flags: readonly string[],
  ): Promise<ReadonlyMap<string, string>> {
    const stdout = await this.manager.systemctl(
      ['show', ...flags, `--property=${names.join(',')}`, '--', this.name],
      options,
    );
    return printedProperties(stdout, names);
  }
}

/** The names that `restart` and `reload-or-restart` can work for. systemd refuses both for each scope: "Job type restart is not applicable for unit a.scope." A name whose type does not say that it is a scope stays as it is. */
export type RestartableName<N extends UnitName> = [N] extends [
  UnitName<'scope'>,
]
  ? UnitName<Exclude<UnitType, 'scope'>>
  : N;

/** One unit of a type that a caller can start. The package exports the type only. */
export abstract class StartableUnit<
  N extends UnitName,
  S extends Loaded,
  P extends string,
  C extends Connection = Connection,
> extends UnitView<N, S, P, C> {
  /** Resolves when the start job is done. For Type=oneshot that is when the program ended. A start that fails always rejects. A unit with a condition that does not hold, such as `ConditionPathExists=`, counts as started, and nothing ran: `state()` then says `inactive`. `state()` after it does not always tell: a mount whose device never came is `inactive`, with `result` `success`. */
  async start(
    options?: JobOptions & { jobMode?: StartJobMode },
  ): Promise<void> {
    await this.run('start', options, jobFlags(options), []);
  }

  /** Resolves when the unit is stopped. */
  async stop(options?: StopOptions & { jobMode?: StopJobMode }): Promise<void> {
    await this.run('stop', options, jobFlags(options), []);
  }

  /** Also starts a unit that does not run. */
  async restart(
    this: StartableUnit<RestartableName<N>, S, P, C>,
    options?: JobOptions & { jobMode?: RestartJobMode },
  ): Promise<void> {
    await this.run('restart', options, jobFlags(options), []);
  }

  /** Leaves a unit that does not run alone. */
  async tryRestart(
    options?: StopOptions & { jobMode?: RestartJobMode },
  ): Promise<void> {
    await this.run('try-restart', options, jobFlags(options), []);
  }

  async reloadOrRestart(
    this: StartableUnit<RestartableName<N>, S, P, C>,
    options?: StopOptions & { jobMode?: RestartJobMode },
  ): Promise<void> {
    await this.run('reload-or-restart', options, jobFlags(options), []);
  }

  async tryReloadOrRestart(
    options?: StopOptions & { jobMode?: RestartJobMode },
  ): Promise<void> {
    await this.run('try-reload-or-restart', options, jobFlags(options), []);
  }

  /** Starts the unit and stops each other one. For a unit with AllowIsolate=. A rejection does not mean that nothing stopped: when the unit itself cannot start, as a scope that failed, systemd can still stop the others. The verb is a job mode of its own, and systemctl ignores another one. */
  async isolate(options?: Omit<StopOptions, 'jobMode'>): Promise<void> {
    await this.run('isolate', options, jobFlags(options), []);
  }

  /** `wait`: resolves when the unit is no longer active, however it ended: `state()` says how. Needs systemd 263. Rejects when systemd unloads the unit first, "has been removed while waiting for it", as for a user who may only read the manager. */
  async wait(options?: CancelOptions): Promise<void> {
    await answered(this.run('wait', options, [], []));
  }

  /** Rejects for a unit that the manager does not have in memory, as one that is stopped and did not fail can be. */
  async resetFailed(options?: CancelOptions): Promise<void> {
    await this.run('reset-failed', options, [], []);
  }
}

/** One unit of a type that the caller does not know, with what is true of each type. */
export class Unit<
  N extends UnitName = UnitName,
  C extends Connection = Connection,
> extends StartableUnit<N, Loaded, UnitProperty, C> {
  override async state(options?: CancelOptions): Promise<NotLoaded | Loaded> {
    const facts = await this.properties(STATE_PROPERTIES, options, []);
    return notLoaded(facts) ?? loaded(facts);
  }
}

/** A unit that starts processes. The package exports the type only. */
export abstract class ProcessUnit<
  N extends UnitName,
  S extends Loaded,
  P extends string,
  C extends Connection = Connection,
> extends StartableUnit<N, S, P, C> {
  async kill<G extends ProcessSignal>(
    processSignal: G,
    options?: ControlKillOptions<G>,
  ): Promise<void> {
    await this.sendSignal(processSignal, options);
  }

  /** `clean`: for a unit that is stopped. Rejects when it has nothing of that kind. */
  async clean(
    what: readonly [CleanResource, ...CleanResource[]],
    options?: CancelOptions,
  ): Promise<void> {
    await this.run('clean', options, [`--what=${what.join(',')}`], []);
  }
}

/** The error for a verb that needs the definition of a unit, when the manager has no usable one. */
export function notLoadedError(
  failure: ProgramFailedError,
  name: UnitName,
  unit: NotLoaded,
): ProgramError {
  switch (unit.loadState) {
    case 'not-found':
      return new UnitNotFoundError(failure, name);
    case 'masked':
      return new UnitMaskedError(failure, name);
    case 'bad-setting':
    case 'error':
      return new UnitRefusedError(failure, name, unit.loadError);
  }
}

/** `wait` and `kill --wait` exit with a code that says how the unit ended, and write nothing to stderr. */
async function answered(call: Promise<string>): Promise<void> {
  try {
    await call;
  } catch (error) {
    if (!(error instanceof ProgramFailedError) || !isAnswer(error)) throw error;
  }
}

/** What systemctl(1) has for `kill`. Each unit type takes a part of it. */
export type SignalOptions = KillWait & {
  whom?: 'main' | 'control' | 'all' | 'cgroup';
  subgroup?: AbsolutePath;
  value?: number;
};

function killFlags(
  processSignal: ProcessSignal,
  options: SignalOptions | undefined,
): readonly string[] {
  return [
    `--signal=${processSignal}`,
    ...(options?.whom === undefined ? [] : [`--kill-whom=${options.whom}`]),
    ...(options?.subgroup === undefined
      ? []
      : [`--kill-subgroup=${options.subgroup}`]),
    ...(options?.value === undefined ? [] : [`--kill-value=${options.value}`]),
    ...(options?.wait === true ? ['--wait'] : []),
  ];
}

/** The text of `Markers`, which is a property of a unit and no key of a file. */
function markerAssignments(
  markers: LiveUnitProperties['Markers'],
): readonly string[] {
  if (markers === undefined) return [];
  return [
    `Markers=${typeof markers === 'string' ? markers : markers.join(' ')}`,
  ];
}

export function runtimeFlags(options?: RuntimeOptions): readonly string[] {
  return options?.runtime === true ? ['--runtime'] : [];
}

export function jobFlags(options?: {
  jobMode?: JobMode;
  noBlock?: true;
  wait?: true;
}): readonly string[] {
  return [
    ...(options?.jobMode === undefined
      ? []
      : [`--job-mode=${options.jobMode}`]),
    ...(options?.noBlock === true ? ['--no-block'] : []),
    ...(options?.wait === true ? ['--wait'] : []),
  ];
}

const UNIT_NAME = new RegExp(
  String.raw`^[\w:.\\-][\w:.\\@-]*\.(?:${UNIT_TYPES.join('|')})$`,
);
const TEMPLATE_NAME = /^[^@]+@\.[a-z]+$/;

/** Whether a manager can have a unit of this name: as `unit_name_is_valid()` of systemd, without the templates. */
function isLoadableName(name: string): boolean {
  return (
    name.length <= 255 && UNIT_NAME.test(name) && !TEMPLATE_NAME.test(name)
  );
}

/** What `show` printed for the names that it was asked for. A line that begins with none of them belongs to the value before it. */
function printedProperties(
  stdout: string,
  names: readonly string[],
): ReadonlyMap<string, string> {
  const printed = new Map<string, string>();
  let name: string | undefined;
  for (const line of stdout.replace(/\n$/, '').split('\n')) {
    const begun = names.find((asked) => line.startsWith(`${asked}=`));
    name = begun ?? name;
    if (name === undefined) continue;
    const value = begun === undefined ? line : line.slice(begun.length + 1);
    const before = printed.get(name);
    printed.set(name, before === undefined ? value : `${before}\n${value}`);
  }
  return printed;
}

function hasEach<N extends string>(
  facts: Readonly<Record<string, string>>,
  names: readonly N[],
): facts is Readonly<Record<N, string>> {
  return names.every((name) => Object.hasOwn(facts, name));
}
