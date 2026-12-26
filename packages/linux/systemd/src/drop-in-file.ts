import type { Kind, SECTIONS } from './directives.generated.ts';
import type * as Keys from './directives.generated.ts';
import {
  type TemplateName,
  type UnitName,
  type UnitType,
  typeOfName,
} from './names.ts';
import type { PathDefinition, Watch } from './path-file.ts';
import { renderDropIn } from './render.ts';
import type { TimerSection } from './timer-file.ts';
import { isTemplate, isUnitFileName } from './unit-directory.ts';
import {
  type DropIn,
  type DropInId,
  type NeverFails,
  type NoFailedState,
  type NonServiceProcessKeys,
  type Only,
  type ProcessKeys,
  type ResourceKeys,
  type UnitSection,
  checkDropInName,
  checkFileName,
} from './unit-file.ts';
import type { FiniteTimeSpan, ManagerKind } from './values.ts';

/** A drop-in, from its keys. Pure: the same keys give the same `text`, whatever their order. */
export class DropInFile<
  U extends DropInId['unit'],
  M extends ManagerKind,
> implements DropIn<M> {
  readonly unit: U;
  readonly name: `${string}.conf`;
  readonly text: string;
  readonly manager: M;

  constructor(
    definition: DropInId & { unit: U; manager: M } & NoInfer<
        DropInDefinition<U, M>
      >,
  ) {
    check(definition);
    const { unit, name, manager, ...sections } = definition;
    this.unit = unit;
    this.name = name;
    this.text = renderDropIn(sections);
    this.manager = manager;
  }
}
/** `U` is the unit itself, such as `'a.service'`, because the sections come from its type and [Install] from its name. A name of many units, such as `` `${string}.service` ``, has a member for each type that it can have. */
export type DropInDefinition<
  U extends DropInId['unit'],
  M extends ManagerKind,
> = U extends unknown
  ? {
      unit: U;
      /** Files are read in the order of their names. systemd reads one file of each name: the one for the unit hides the one for its type. */
      name: `${string}.conf`;
      manager: M;
      Unit?: Override<UnitSection<M>, 'Unit'>;
    } & Installed<U> &
      SectionsOf<U, M>
  : never;
type SectionsOf<U, M extends ManagerKind> = {
  [T in UnitType]: U extends T | UnitName<T>
    ? TypeSections<M>[T] & { [O in Capitalize<Exclude<UnitType, T>>]?: never }
    : never;
}[UnitType];
/**
 * `systemctl enable` reads [Install] in the drop-ins of a unit and of a template, and in none for a type or for a name prefix: it says nothing, and enables the unit by what its own file has. `DefaultInstance` is for a template alone.
 *
 * A unit can have a name that ends in `-` itself, and `systemctl enable` reads the [Install] of a drop-in for a unit `foo-.service` that is there. It is refused all the same: such a name nearly always means the prefix, and nothing tells the two apart.
 *
 * `WantedBy`, `RequiredBy`, `UpheldBy` and `Alias` are lists of their own. An empty `Also` does nothing, and systemd does not say so.
 */
type Installed<U> = U extends UnitType | NamePrefix<U>
  ? {
      /** `systemctl enable` reads no [Install] in a drop-in for a type or for a name prefix, such as `foo-.service`. */
      Install?: never;
    }
  : U extends TemplateName
    ? { Install?: Override<Keys.InstallKeys, 'Install'> }
    : {
        Install?: Override<
          Omit<Keys.InstallKeys, 'DefaultInstance'>,
          'Install'
        > & { DefaultInstance?: never };
      };
/** `foo-.service`. The root folder and the root slice are `-.mount` and `-.slice`, and `a@-.service` is an instance: no prefix. */
type NamePrefix<U> = U extends `-.${UnitType}` | `${string}@${string}`
  ? never
  : `${string}-.${UnitType}`;

/**
 * A drop-in adds to a list, and changes any other value. `reset` first takes away what the files before this one say, and `then` is the value after that. What this file gives stays, because every reset is written before the first value.
 *
 * Where systemd keeps several keys in one place, an empty one takes them all away and systemd does not say so. Such a family has one key that resets it, and its members have no `reset`: `Timer: { Timers: { reset: true }, OnCalendar: […] }`. See `Families`.
 *
 * systemd cannot take away a dependency, and ignores the empty text of most keys with one value, such as `PrivateTmp`, `RestartSec` and `Type`. Those have no `reset`, and neither has a key where a reset changes nothing about the next value: give the value that you want.
 *
 * systemd 263 resets `SocketProtocol`, and 259 ignores that: "Protocol not supported".
 */
export type Override<S, Section extends keyof typeof SECTIONS> = {
  [K in keyof S]?:
    | S[K]
    | (K extends Kept<Section> | MemberOnly | ResetInVain
        ? never
        : K extends Refilled
          ? Refill<Exclude<S[K], undefined>>
          : Reset<Exclude<S[K], undefined>>);
} & {
  readonly [F in FamilyOf<keyof (typeof SECTIONS)[Section]>]?: {
    readonly reset: true;
  };
};
interface Reset<V> {
  readonly reset: true;
  readonly then?: V;
}

/**
 * The keys that an empty value takes away together, by the key that resets them. A new family is a row here and one in `FAMILY_RESETS` of render.ts, and a new `Condition…` key needs neither.
 *
 * `Conditions`, `Asserts` and `Paths` are the names of the lists in org.freedesktop.systemd1(5). systemd.timer(5) says "the list of timers", and systemd.exec(5) "list of bind mounts". `LoadCredentials` and `SetCredentials` are the fields of systemd's source. Where it has no word, the name says each member.
 */
export interface Families {
  Conditions: `Condition${string}`;
  /** The conditions stay. */
  Asserts: `Assert${string}`;
  /** `OnClockChange` and `OnTimezoneChange` stay. */
  Timers: 'OnCalendar' | `On${string}Sec`;
  Paths: Watch;
  BindMounts: 'BindPaths' | 'BindReadOnlyPaths';
  /** `ImportCredential` stays. */
  LoadCredentials: 'LoadCredential' | 'LoadCredentialEncrypted';
  SetCredentials: 'SetCredential' | 'SetCredentialEncrypted';
  IOSchedulingClassAndPriority: 'IOSchedulingClass' | 'IOSchedulingPriority';
  /** `CPUSchedulingResetOnFork` stays. */
  CPUSchedulingPolicyAndPriority:
    'CPUSchedulingPolicy' | 'CPUSchedulingPriority';
  /** The mode goes back to 0755, so a private folder needs its mode again. */
  RuntimeDirectoryAndMode: DirectoryAndMode<'Runtime'>;
  StateDirectoryAndMode: DirectoryAndMode<'State'>;
  CacheDirectoryAndMode: DirectoryAndMode<'Cache'>;
  LogsDirectoryAndMode: DirectoryAndMode<'Logs'>;
  ConfigurationDirectoryAndMode: DirectoryAndMode<'Configuration'>;
}
type DirectoryAndMode<D extends string> = `${D}Directory` | `${D}DirectoryMode`;
type MemberOnly = Families[keyof Families];
/** The families of a section with these keys. `Listen` and `StandardInput` hold the values of their family too, so each is a key of its section. */
type FamilyOf<K> = {
  [F in keyof Families]: [Extract<K, Families[F]>] extends [never] ? never : F;
}[keyof Families];

/**
 * The empty value of these keys is no default, so a reset needs the value after it:
 *
 * - `CapabilityBoundingSet`: no capability at all.
 * - `Delegate`: the delegation is on.
 * - `StandardInput`: only the `data` is empty, and any other input stays.
 */
type Refilled = 'CapabilityBoundingSet' | 'Delegate' | 'StandardInput';
/**
 * The keys with one value whose empty value is no default either, so a reset before a value does nothing, and one with no value gives something else than a unit that never had the key:
 *
 * - `StartupMemory…`: no limit while the machine starts and stops, in place of the one of `MemoryMax` and the others. With `MemoryMax=50M` the service had `memory.max` = `max`.
 * - `OOMScoreAdjust`: the value of the process of the manager, and not `DefaultOOMScoreAdjust`.
 * - `TimeoutAbortSec`: `TimeoutStopSec`, and not `DefaultTimeoutAbortSec`.
 * - `MemoryLow` and `MemoryMin`: 0. On systemd 259 a unit without the key has the `DefaultMemoryLow` and `DefaultMemoryMin` of its slice.
 */
export type ResetInVain =
  | `StartupMemory${string}`
  | 'OOMScoreAdjust'
  | 'TimeoutAbortSec'
  | 'MemoryLow'
  | 'MemoryMin';
/** After a reset, systemd takes a deny list away from nothing. */
interface Refill<V> {
  readonly reset: true;
  readonly then: Exclude<V, { readonly deny: unknown }>;
}

/** What systemd does with the empty text of these kinds: it ignores the line, and most times prints "Failed to parse". */
export const KEPT_KINDS = [
  'bool',
  'bus_name',
  'collect_mode',
  'device_policy',
  'emergency_action',
  'exec_cpu_sched_prio',
  'exec_keyring_mode',
  'exec_memory_thp',
  'exec_output',
  'exec_preserve_mode',
  'exec_utmp_mode',
  'iec_size',
  'iec_size_long',
  'install_also',
  'int',
  'job_mode',
  'job_running_timeout_sec',
  'job_timeout_sec',
  'limit_count',
  'limit_nice',
  'limit_size',
  'limit_span',
  'log_facility',
  'log_level',
  'long',
  'managed_oom_preference',
  'mode',
  'notify_access',
  'nsec',
  'oom_policy',
  'pressure_watch',
  'private_bpf',
  'private_pids',
  'private_tmp',
  'private_users',
  'proc_subset',
  'protect_control_groups',
  'protect_home',
  'protect_proc',
  'protect_system',
  'sec',
  'sec_fix_0',
  'service_exit_type',
  'service_restart',
  'service_restart_mode',
  'service_sockets',
  'service_timeout',
  'service_timeout_failure_mode',
  'service_type',
  'signal',
  'socket_bind',
  'socket_defer_trigger',
  'socket_service',
  'socket_timestamping',
  'trigger_unit',
  'unit_deps',
  'unit_mounts_for',
  'unit_slice',
  'unsigned',
] as const satisfies readonly Kind[];
/** The keys of a section that systemd cannot reset. */
type Kept<S extends keyof typeof SECTIONS> = {
  [
    K in keyof (typeof SECTIONS)[S]
  ]: (typeof SECTIONS)[S][K] extends (typeof KEPT_KINDS)[number] ? K : never;
}[keyof (typeof SECTIONS)[S]];

/** The section of each unit type, all keys optional. A new unit type is one line. */
export interface TypeSections<M extends ManagerKind> {
  service: {
    Service?: Override<
      Keys.ServiceKeys &
        ProcessKeys<M> &
        Keys.ManagedOOMKeys &
        Keys.DelegateKeys &
        Only<M, Keys.SystemServiceKeys> &
        FiniteDelays,
      'Service'
    >;
  };
  socket: {
    Socket?: Override<Keys.SocketKeys & NonServiceProcessKeys<M>, 'Socket'>;
  };
  mount: {
    Mount?: Override<Keys.MountKeys & NonServiceProcessKeys<M>, 'Mount'>;
  };
  /** systemd.automount(5) and systemd.swap(5): only for the system manager, and the user manager of root. */
  automount: {
    manager: 'system';
    Automount?: Override<Keys.AutomountKeys, 'Automount'>;
  };
  swap: {
    manager: 'system';
    Swap?: Override<Keys.SwapKeys & NonServiceProcessKeys<M>, 'Swap'>;
  };
  /** systemd ignores the `Unit` of a drop-in when the path unit has one already. */
  path: {
    Path?: Override<
      Omit<Keys.PathKeys, 'Unit'> & Pick<PathDefinition<M>['Path'], 'Unit'>,
      'Path'
    >;
  };
  /** systemd ignores the `Unit` of a drop-in when the timer has one already. */
  timer: {
    Timer?: Override<
      Omit<Keys.TimerKeys, 'Unit'> & Pick<TimerSection, 'Unit'>,
      'Timer'
    >;
  };
  slice: {
    Slice?: Override<
      Keys.SliceKeys &
        Keys.ManagedOOMKeys &
        Omit<ResourceKeys<M>, 'Slice' | 'TasksMax'>,
      'Slice'
    > &
      /** `TasksMax=` gives a slice the default of the services, `DefaultTasksMax`. A slice without the key has `infinity`, so give that. */
      Pick<Keys.ResourceControlKeys, 'TasksMax'>;
  } & NeverFails;
  scope: {
    Scope?: Override<
      Keys.ScopeKeys &
        Keys.KillKeys &
        Keys.ManagedOOMKeys &
        Keys.DelegateKeys &
        ResourceKeys<M>,
      'Scope'
    >;
    /** A scope has no unit file, so nothing enables it. */
    Install?: never;
  };
  target: NoFailedState;
  device: NeverFails;
}
/** systemd ignores `RestartSteps` and the random delay when these are infinite. */
export interface FiniteDelays {
  RestartMaxDelaySec?: FiniteTimeSpan;
  RestartRandomizedDelaySec?: FiniteTimeSpan;
}

/** What systemd never reads. The types say it of [Install] for a unit whose name they know, and not for one of a wide type, such as `ServiceName`. */
function check({
  unit,
  name,
  Install,
}: DropInId & { readonly Install?: object }): void {
  // A type alone, such as `service`, has no suffix.
  const type = typeOfName(unit);
  if (type !== undefined) checkFileName(unit, type);
  checkDropInName(name);
  if (Install === undefined) return;
  // As `NamePrefix`.
  if (type === undefined || /^(?!-\.)[^@]*-\.[a-z]+$/.test(unit))
    throw new RangeError(
      'Install: systemctl enable reads no [Install] in a drop-in for a type or for a name prefix, such as foo-.service',
    );
  if (
    'DefaultInstance' in Install &&
    Install.DefaultInstance !== undefined &&
    !(isUnitFileName(unit) && isTemplate(unit))
  )
    throw new RangeError(
      'DefaultInstance of [Install]: systemctl enable ignores it in a unit that is no template',
    );
}
