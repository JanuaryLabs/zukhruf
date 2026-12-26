import { type WithoutSpecifiers, assignments } from './assignment.ts';
import type * as Keys from './directives.generated.ts';
import { ProgramFailedError } from './errors.ts';
import {
  type Connection,
  type LocalConnection,
  Manager,
  type OwnConnection,
  type StopOptions,
  askManager,
} from './manager.ts';
import { type AbsolutePath, type UnitName, checkArgument } from './names.ts';
import type { PathDefinition } from './path-file.ts';
import {
  type CancelOptions,
  type SystemdOptions,
  UNATTENDED,
} from './program.ts';
import { Scope } from './scope.ts';
import type { ServiceProcess } from './service-file.ts';
import { Service, type ServiceName } from './service.ts';
import type { SocketSection } from './socket-file.ts';
import type { TimerSection } from './timer-file.ts';
import type { ProcessKeys } from './unit-file.ts';
import { type StartJobMode, jobFlags, notLoadedError } from './unit.ts';
import type { ManagerKind } from './values.ts';

export type ScopeName = UnitName<'scope'>;

/** The keys take no `specified`: systemd expands no specifier in a property, and a `%` arrives as it is written. */
export interface TransientService {
  name: ServiceName;
  Unit?: TransientUnit<Keys.TransientServiceKey>;
  Service: TransientSection<
    TransientServiceKeys,
    Exclude<
      Keys.TransientServiceKey,
      'ExecStart' | 'NUMAPolicy' | TypeKey | UnreadKey
    >
  > &
    TransientType<ServiceProcess> &
    ReadNumaPolicy & {
      /** Each word is literal. */
      ExecStart: readonly [program: AbsolutePath, ...args: string[]];
    };
}

/** For `trigger()`: with `RefuseManualStart: true` the timer, the path or the socket still starts the service, and `systemctl start` does not. */
export type TriggeredService = TransientService & {
  Unit?: { RefuseManualStart?: boolean };
};

/** The program runs as a child of the command, not of the manager. */
export interface TransientScope {
  name: ScopeName;
  Unit?: TransientUnit<Keys.TransientScopeKey>;
  Scope?: TransientSection<
    TransientScopeKeys,
    Exclude<Keys.TransientScopeKey, UnreadKey>
  >;
  run: readonly [program: AbsolutePath, ...args: string[]];
}

type TypeKey = 'Type' | 'GuessMainPID' | 'ReloadSignal';
/** The two keys that only one `Type` uses, by the rules of a service file, or neither key with any `Type` or none. */
export type TransientType<P extends ServiceProcess> =
  | { Type?: P['Type']; GuessMainPID?: never; ReloadSignal?: never }
  | (P extends unknown ? Pick<P, TypeKey> : never);

/** systemd does not read these from the file that it writes itself, so a reload of the manager loses each value: it writes the bytes of `SetCredentialEncrypted` with no Base64, and the `…PressureThresholdSec` by another name, `…ThresholdUSec=`. 259 writes the images with no path, and `RootImageOptions` with no options. */
const UNREAD_KEYS = [
  'SetCredentialEncrypted',
  'CPUPressureThresholdSec',
  'IOPressureThresholdSec',
  'MemoryPressureThresholdSec',
  'ExtensionImages',
  'MountImages',
  'RootImageOptions',
] as const;
export type UnreadKey = (typeof UNREAD_KEYS)[number];
/** The same for `NUMAPolicy`, which it does not write. With a `NUMAMask`, this is what it then has, and with none it has no policy. */
const READ_NUMA_POLICY = 'preferred';
export type ReadNumaPolicy =
  | { NUMAPolicy?: never }
  | {
      NUMAPolicy: typeof READ_NUMA_POLICY;
      NUMAMask: Required<Keys.ExecKeys>['NUMAMask'];
    };

/**
 * A caller starts the unit by hand, and with `RefuseManualStart: true` systemd answers "Operation refused, unit a.service may be requested by dependency only".
 *
 * systemd 259 refuses `JobTimeoutSec`: "Cannot set property JobTimeoutUSec, or unknown property".
 */
export type TransientUnit<Allowed extends string> = TransientSection<
  Keys.UnitKeys<ManagerKind>,
  Exclude<Allowed, 'RefuseManualStart'>
>;
/** Each member of a union of sections, with the keys that systemd-run sets. */
export type TransientSection<S, Allowed extends string> = S extends unknown
  ? WithoutSpecifiers<Pick<S, Extract<keyof S, Allowed>>>
  : never;

export type TransientServiceKeys = Keys.ServiceKeys &
  Keys.SystemServiceKeys &
  ProcessKeys<'system'> &
  Keys.ManagedOOMKeys &
  Keys.DelegateKeys;
export type TransientScopeKeys = Keys.ScopeKeys &
  Keys.KillKeys &
  Keys.ResourceControlKeys &
  Keys.SystemResourceControlKeys &
  Keys.ManagedOOMKeys &
  Keys.DelegateKeys;

/** Exactly one of the three. With no `Unit`: a transient trigger starts the unit of its own name. */
export type TransientTrigger =
  | {
      Timer: WithoutSpecifiers<TimerSection> & { Unit?: never };
      Path?: never;
      Socket?: never;
    }
  | {
      Path: WithoutSpecifiers<PathDefinition<'any'>['Path']> & { Unit?: never };
      Timer?: never;
      Socket?: never;
    }
  | { Socket: TransientSocket; Timer?: never; Path?: never };

/** `Accept` is no `true`: the socket would start an instance of a template for each connection, and a transient service is none. */
export type TransientSocket = TransientSection<
  Extract<SocketSection<'any'>, { Accept?: false }>,
  | Exclude<
      Extract<keyof Keys.SocketKeys, Keys.TransientSocketKey>,
      // "Cannot set property SmackLabelIPIn, or unknown property."
      'SmackLabelIPIn'
    >
  | 'Listen'
>;

/** Pipes: `--pipe`. Terminal: `--pty`. Wait: `--wait`, with no stream. A scope always keeps the streams of the command. */
export type RunTies<C extends Connection> =
  | 'wait'
  /** systemd-run refuses the streams over `--host`. */
  | ([C] extends [LocalConnection] ? 'pipes' | 'terminal' : never)
  /** The program is a child of the command, and only a manager of this machine, for this user or for the machine, can take it into a scope. */
  | ([C] extends [OwnConnection] ? 'scope' : never);

/** For `pipes`: systemd-run puts its own streams in place of these three, without a word. */
export type PipedService = TransientService & {
  Service: {
    StandardInput?: never;
    StandardOutput?: never;
    StandardError?: never;
  };
};
/** For `terminal`: systemd-run also makes the terminal itself. */
export type TerminalService = PipedService & { Service: { TTYPath?: never } };

/** As for a start: "--job-mode=triggering is only valid for stop." */
export type RunOptions = StopOptions & { jobMode?: StartJobMode };

/** Units with no file. A manager makes them, and forgets them when they end. One that failed stays until `resetFailed()`, unless its `CollectMode` is `inactive-or-failed`. After a reload the manager reads the unit from a file that systemd wrote, and a value that would change there is a RangeError: see the README. */
export class SystemdRun<C extends Connection = Connection> {
  readonly connection: C;
  readonly #options: SystemdOptions;

  constructor(connection: C, options: SystemdOptions) {
    this.connection = connection;
    this.#options = options;
  }

  /** Starts a service now. Resolves when it is started, or with `noBlock` when the job is in the queue. A service with a condition that does not hold counts as started, and nothing ran. */
  async service(
    definition: TransientService,
    options?: RunOptions,
  ): Promise<void> {
    await this.#run(
      [...jobFlags(options), ...this.#serviceArguments(definition)],
      options,
    );
  }

  /** Makes a timer, a path or a socket that starts the service, or that starts a unit which is there. When the job of the trigger fails and the manager has not loaded that unit, the error is a UnitNotFoundError, a UnitMaskedError or a UnitRefusedError. */
  async trigger(
    trigger: TransientTrigger,
    starts: TriggeredService | ServiceName,
    options?: RunOptions,
  ): Promise<void> {
    const args = [...jobFlags(options), ...triggerArguments(trigger)];
    if (typeof starts !== 'string') {
      await this.#run([...args, ...this.#serviceArguments(starts)], options);
      return;
    }
    const service = new Service(this.#manager(), starts);
    try {
      await this.#run([...args, `--unit=${service.name}`], options);
    } catch (error) {
      if (
        !(error instanceof ProgramFailedError) ||
        !TRIGGER_FAILED.test(error.stderr)
      )
        throw error;
      const state = await service.state(options);
      throw state.loadState === 'loaded'
        ? error
        : notLoadedError(error, starts, state);
    }
  }

  /**
   * The command that runs a program as a unit and ends when the unit does. The caller starts it, with `Command` of `@zukhruf/process`, so it owns the streams and gets the exit. For a unit with a condition that does not hold, the exit code is 0, and nothing ran.
   *
   * With `terminal` and `scope`, the unit also ends with the command. With `wait` and `pipes` it does not: after an abort or a timeout of the command, the service still runs and keeps its name. Call `stop()` of its `Service`. With `pipes`, do it before you wait for the end of the command: the service still holds the streams, and `Command` waits until they close.
   *
   * With `wait` and `pipes`, the exit code for a program that a signal ended is 255, as for `exit 255`. `lastExit` of the `state()` of its `Service` tells them apart while the manager has the unit.
   */
  command(
    service: TransientService,
    ties: Extract<RunTies<C>, 'wait'>,
  ): readonly [program: string, ...args: string[]];
  command(
    service: PipedService,
    ties: Extract<RunTies<C>, 'pipes'>,
  ): readonly [program: string, ...args: string[]];
  command(
    service: TerminalService,
    ties: Extract<RunTies<C>, 'terminal'>,
  ): readonly [program: string, ...args: string[]];
  command(
    scope: TransientScope,
    ties: Extract<RunTies<C>, 'scope'>,
  ): readonly [program: string, ...args: string[]];
  command(
    unit: TransientService | TransientScope,
    ties: RunTies<C>,
  ): readonly [program: string, ...args: string[]] {
    return [
      'systemd-run',
      ...this.connection,
      ...FLAGS,
      TIES[ties],
      ...('run' in unit
        ? this.#scopeArguments(unit)
        : this.#serviceArguments(unit)),
    ];
  }

  async #run(args: readonly string[], options?: CancelOptions): Promise<void> {
    await askManager(
      'systemd-run',
      this.connection,
      [...FLAGS, ...args],
      this.#options,
      options,
    );
  }

  /** systemd-run renames a unit whose name is not valid, with exit code 0. So the handle of the unit checks the name. */
  #serviceArguments({
    name,
    Unit,
    Service: { ExecStart, ...keys },
  }: TriggeredService): readonly string[] {
    return [
      `--unit=${new Service(this.#manager(), name).name}`,
      ...(Unit === undefined ? [] : properties('property', 'Unit', Unit)),
      ...properties('property', 'Service', keys),
      ...programArguments(name, ExecStart),
    ];
  }

  #scopeArguments({
    name,
    Unit,
    Scope: keys,
    run,
  }: TransientScope): readonly string[] {
    return [
      `--unit=${new Scope(this.#manager(), name).name}`,
      ...(Unit === undefined ? [] : properties('property', 'Unit', Unit)),
      ...(keys === undefined ? [] : properties('property', 'Scope', keys)),
      ...programArguments(name, run),
    ];
  }

  #manager(): Manager<C> {
    return new Manager(this.connection, this.#options);
  }
}

const FLAGS = [...UNATTENDED, '--expand-environment=no'] as const;

/** What systemd writes when the job of a timer, a path or a socket fails (`check_wait_response()` of bus-wait-for-jobs.c). A name that is in use or a value that systemd refuses fails before there is a job, whatever the unit that the trigger starts. */
const TRIGGER_FAILED = /^Job failed\./m;

const TIES = {
  wait: '--wait',
  pipes: '--pipe',
  terminal: '--pty',
  scope: '--scope',
} as const satisfies Record<RunTies<OwnConnection>, string>;

function programArguments(
  unit: ServiceName | ScopeName,
  words: readonly string[],
): readonly string[] {
  for (const word of words)
    checkArgument(word, `A word of the program of ${unit}`);
  return ['--', ...words];
}

function triggerArguments(trigger: TransientTrigger): readonly string[] {
  if (trigger.Path !== undefined)
    return properties('path-property', 'Path', trigger.Path);
  if (trigger.Socket !== undefined)
    return properties('socket-property', 'Socket', trigger.Socket);
  const { OnClockChange, OnTimezoneChange, ...keys } = trigger.Timer;
  return [
    // systemd-run 259 takes neither of the two as the only `--timer-property`.
    ...(OnClockChange === true ? ['--on-clock-change'] : []),
    ...(OnTimezoneChange === true ? ['--on-timezone-change'] : []),
    ...properties('timer-property', 'Timer', keys),
  ];
}

function properties(
  option: 'property' | `${'timer' | 'path' | 'socket'}-property`,
  section: 'Unit' | 'Service' | 'Scope' | 'Timer' | 'Path' | 'Socket',
  keys: object,
): readonly string[] {
  // A value of a wider type hides its keys from the compiler.
  const unread = UNREAD_KEYS.find((key) => Object.hasOwn(keys, key));
  if (unread !== undefined)
    throw new RangeError(
      `${unread} of [${section}]: systemd keeps the value in a file that it writes itself, and 263 or 259 does not read it back at a reload of the manager`,
    );
  // The rule of `ReadNumaPolicy`.
  if (
    'NUMAPolicy' in keys &&
    !(keys.NUMAPolicy === READ_NUMA_POLICY && 'NUMAMask' in keys)
  )
    throw new RangeError(
      `NUMAPolicy of [${section}]: systemd keeps the unit in a file that it writes itself, without the policy, and at a reload of the manager only \`${READ_NUMA_POLICY}\` with a NUMAMask comes back`,
    );
  return assignments(section, keys).map(
    (assignment) => `--${option}=${assignment}`,
  );
}
