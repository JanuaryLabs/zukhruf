import { poll } from '@zukhruf/async';
import type { Environment } from '@zukhruf/process';

import type * as Keys from './directives.generated.ts';
import {
  ClientSideInstallError,
  ManagerUnavailableError,
  PermissionDeniedError,
  ProgramError,
  ProgramFailedError,
  type SystemdError,
  isAnswer,
} from './errors.ts';
import {
  type AbsolutePath,
  type UnitName,
  type UnitType,
  isUnitName,
} from './names.ts';
import {
  type CancelOptions,
  type SystemdOptions,
  UNATTENDED,
  completeSystemdProgram,
  isBooted,
  managerAnswer,
  runSystemdProgram,
} from './program.ts';
import { ACTIVE_STATES } from './states.ts';
import { type Columns, isWord, tableRows } from './table.ts';

/** A job that nothing can wait on until its unit ends: `stop` and the reloads. */
export type StopOptions = CancelOptions & {
  /** `--job-mode`. Absent: systemctl's own mode, `replace`. */
  jobMode?: Keys.JobMode;
  /** Resolves when the job is in the queue. */
  noBlock?: true;
};

/** What `systemctl` works on: a manager, a tree of unit files, or a disk image. */
export interface Systemctl {
  /** Runs `systemctl <options that select it> <args>` and gives its stdout. A code that is not 0 rejects, also when it is an answer: `is-enabled` of a disabled unit is a ProgramFailedError whose `stdout` is `disabled`. */
  systemctl(
    args: readonly [verb: string, ...args: string[]],
    options?: CancelOptions,
  ): Promise<string>;
}

/** Which manager `systemctl` talks to, as the options of systemctl(1) that select it. `--user` with `--host` is no member: "Cannot access user instance remotely." */
export type Connection = LocalConnection | SystemConnection;

/** The manager of the user of this process, or of this machine. */
export type OwnConnection =
  readonly [runtimeScope: '--user'] | readonly [runtimeScope: '--system'];

/** The variables of a verb on unit files. `install_client_side()` of systemctl looks at no transport: in a chroot, and on a machine that systemd did not boot, it works on the files of this machine and exits with 0, also with `--host=`, `--machine=` or `--capsule=`. */
async function fileVerbVariables(
  verb: string,
  connection: Connection,
): Promise<Environment> {
  if (isOwnConnection(connection)) return {};
  // A check before the act, because the trial is systemctl changing the unit files of this machine. systemctl has no switch for this one.
  if (!(await isBooted())) throw new ClientSideInstallError(verb, connection);
  // `enable_sysv_units()` of systemd 259 looks at no transport either: for `enable`, `disable` and `is-enabled` of a service with a script in the /etc/init.d of this machine, it runs `systemd-sysv-install` here. docs/ENVIRONMENT.md of systemd has the switch.
  return { ...IN_NO_CHROOT, SYSTEMCTL_SKIP_SYSV: '1' };
}

function isOwnConnection(connection: Connection): connection is OwnConnection {
  const [scope] = connection;
  return (
    connection.length === 1 && (scope === '--user' || scope === '--system')
  );
}

/**
 * A manager that systemctl reaches with no ssh: also in a container, of another user of this machine, or of a capsule.
 *
 * A capsule has a service manager of its own, which the system manager runs as `capsule@<name>.service`. Start that service first. Only root reaches the manager. It works as a user manager does, but it starts `capsule@<name>.target` and not `default.target` (capsule@.service(5)): a unit with `WantedBy=default.target` is enabled there and does not start with the capsule.
 */
export type LocalConnection =
  | OwnConnection
  | readonly [
      runtimeScope: '--user' | '--system',
      transport: `--machine=${string}`,
    ]
  | readonly [transport: `--capsule=${string}`];

/** The manager of a machine: this one, a container, or another one over ssh. `--host=<user>@<host>:<port>` runs the `ssh` of the PATH, with the user's own configuration, and `systemd-stdio-bridge` on the other side. */
export type SystemConnection =
  | readonly [runtimeScope: '--system']
  | readonly [
      runtimeScope: '--system',
      transport: `--host=${string}` | `--machine=${string}`,
    ];

/** One service manager, here or on another machine. It knows no unit type and no file. */
export class Manager<C extends Connection = Connection> implements Systemctl {
  readonly connection: C;
  readonly #options: SystemdOptions;

  constructor(connection: C, options: SystemdOptions) {
    this.connection = connection;
    this.#options = options;
  }

  async systemctl(
    args: readonly [verb: string, ...args: string[]],
    options?: CancelOptions,
  ): Promise<string> {
    const [verb] = args;
    const program = new SystemctlProgram(
      this.connection,
      this.#options,
      FILE_VERBS.has(verb)
        ? await fileVerbVariables(verb, this.connection)
        : IN_NO_CHROOT,
    );
    try {
      return await program.run(args, options);
    } catch (error) {
      if (!(error instanceof ProgramFailedError) || isAnswer(error))
        throw error;
      // With the variables of the verb: in a chroot, a verb on the files of this machine asks no manager, so a manager that is not there is not why it failed.
      throw await program.explain(error, options);
    }
  }

  /**
   * `is-system-running`. `offline`: systemd does not run this machine, or this is a chroot with no way to its manager.
   *
   * `wait`: resolves with the first state that is not `initializing` or `starting`. That is the state after the start, or `stopping` when the manager begins to stop before its start is over, or `unknown` when a look lost the manager and the next question reached it. There is no deadline. `signal` ends the wait, and so does a look that fails: the call then rejects with the error of that look, such as a ManagerUnavailableError when the manager is gone. Each look is one short `systemctl`, about 20 in a second at most while the manager starts, and over `--host` each one is a connection of ssh. It is not the `--wait` of systemctl, which can wait for ever: over a bus, such as with `--machine=`, systemctl 259 does not subscribe to the signal of the manager that ends its wait. It hung in 40 of 40 runs where the start ended after the call, and in 0 of 40 with systemctl 263, which subscribes.
   */
  async state(options?: CancelOptions & { wait?: true }): Promise<SystemState> {
    if (options?.wait !== true) return this.#stateNow(options);
    return poll(
      async () => {
        const state = await this.#stateNow(options);
        return isWord(START_STATES, state) ? undefined : state;
      },
      {
        interval: START_POLL_MS,
        signal: options.signal,
        clock: this.#options.clock,
      },
    );
  }

  async #stateNow(options?: CancelOptions): Promise<SystemState> {
    try {
      await this.systemctl(['is-system-running'], options);
      return 'running';
    } catch (error) {
      // systemctl exits with 1 for each other state, and prints it. `offline` is its own answer, which needs no manager.
      if (error instanceof ProgramError) {
        const state = error.stdout.trimEnd();
        if (
          isWord(SYSTEM_STATES, state) &&
          (state === 'offline' || error instanceof ProgramFailedError)
        )
          return state;
      }
      throw error;
    }
  }

  /** `show` with no unit: facts of the manager itself, as systemd prints them. A line of a value that begins with `<name>=`, for a name in the call, is read as that property. */
  async show<N extends Keys.ManagerProperty>(
    names: readonly [N, ...N[]],
    options?: CancelOptions,
  ): Promise<Readonly<Record<N, string>>> {
    const stdout = await this.systemctl(
      ['show', `--property=${names.join(',')}`],
      options,
    );
    const facts = Object.fromEntries(printedProperties(stdout, names));
    // A value can be the environment of the manager, with its secrets, so the error has the names only.
    if (!hasEach(facts, names))
      throw new Error(
        `systemctl show gave no ${names.filter((name) => !Object.hasOwn(facts, name)).join(', ')}`,
      );
    return facts;
  }

  /** `list-units --all`: each unit in memory that fits the filter. */
  async units(
    { types, states, patterns }: UnitFilter,
    options?: CancelOptions,
  ): Promise<readonly UnitSummary[]> {
    const stdout = await this.systemctl(
      [
        'list-units',
        '--all',
        '--output=json',
        ...(types === undefined ? [] : [`--type=${types.join(',')}`]),
        ...(states === undefined ? [] : [`--state=${states.join(',')}`]),
        '--',
        ...(patterns ?? []),
      ],
      options,
    );
    return tableRows('systemctl', stdout, UNIT_COLUMNS).map((row) => ({
      name: row.unit,
      loadState: row.load,
      activeState: row.active,
      subState: row.sub,
      description: row.description,
    }));
  }

  /** `whoami`: the unit that a process belongs to. */
  async unitByPid(pid: number, options?: CancelOptions): Promise<UnitName> {
    const stdout = await this.systemctl(['whoami', '--', String(pid)], options);
    const name = stdout.trimEnd();
    if (!isUnitName(name))
      throw new Error('systemctl whoami gave no name of a unit');
    return name;
  }

  /** `list-machines`: this machine and its containers. Only of the system manager of this machine: with another connection systemctl still lists this machine, with the state of the other manager. */
  async machines(
    this: Manager<readonly [runtimeScope: '--system']>,
    options?: CancelOptions,
  ): Promise<readonly Machine[]> {
    const stdout = await this.systemctl(
      ['list-machines', '--output=json'],
      options,
    );
    const suffix = ' (host)';
    return tableRows('systemctl', stdout, MACHINE_COLUMNS).map(
      ({ name, state, failed, jobs }) => {
        const machine = name.endsWith(suffix)
          ? ({ kind: 'host', name: name.slice(0, -suffix.length) } as const)
          : ({ kind: 'container', name } as const);
        return state === 'n/a'
          ? { ...machine, state: 'unknown' }
          : { ...machine, state, failedUnits: failed, jobs };
      },
    );
  }

  /** `daemon-reload`: reads all unit files again. */
  async reload(options?: CancelOptions): Promise<void> {
    await this.systemctl(['daemon-reload'], options);
  }

  /** `daemon-reexec`: the manager starts itself again and keeps its units. */
  async reexecute(options?: CancelOptions): Promise<void> {
    await this.systemctl(['daemon-reexec'], options);
  }

  /** `enqueue-marked`: does to each unit what its `Markers` says. Needs systemd 260. */
  async enqueueMarked(
    options?: CancelOptions & {
      /** Resolves when the jobs are in the queue. */
      noBlock?: true;
    },
  ): Promise<void> {
    await this.systemctl(
      ['enqueue-marked', ...(options?.noBlock === true ? ['--no-block'] : [])],
      options,
    );
  }

  /** `exit`: ends the manager. Resolves when the job is in the queue. For the system manager of a machine that is no container, systemctl(1) calls it equivalent to `poweroff`. */
  async exit(exitCode: number, options?: CancelOptions): Promise<void> {
    await this.systemctl(['exit', '--', String(exitCode)], options);
  }

  /** `switch-root`: from an initrd into the real system. Resolves when the manager accepted the call. The manager then starts again in the new root and kills the calling process, with SIGTERM. */
  async switchRoot(
    root: AbsolutePath,
    init?: AbsolutePath,
    options?: CancelOptions,
  ): Promise<void> {
    await this.systemctl(
      ['switch-root', '--', root, ...(init === undefined ? [] : [init])],
      options,
    );
  }
}

/** The verbs of systemctl that work on unit files, those of systemctl.c with no VERB_ONLINE_ONLY but `is-system-running`. In a chroot, systemctl does them there itself, and for a connection with no transport that is what the caller asked for. With IN_NO_CHROOT it would ask the manager where the chroot has a way to one, and so change the files of the machine. */
const FILE_VERBS: ReadonlySet<string> = new Set([
  'add-requires',
  'add-wants',
  'disable',
  'enable',
  'get-default',
  'is-enabled',
  'link',
  'list-unit-files',
  'mask',
  'preset',
  'preset-all',
  'reenable',
  'revert',
  'set-default',
  'unmask',
]);

/** Without it, systemctl in a chroot does nothing for each verb that asks a manager, writes "Running in chroot, ignoring command" and exits with 0. With it, systemctl asks the manager, and fails where the chroot has no way to one: docs/ENVIRONMENT.md of systemd. */
const IN_NO_CHROOT: Environment = { SYSTEMD_IN_CHROOT: '0' };

/** The systemctl of one manager, with the variables that a call of it needs. */
class SystemctlProgram {
  readonly #connection: Connection;
  readonly #systemd: SystemdOptions;
  readonly #variables: Environment;

  constructor(
    connection: Connection,
    systemd: SystemdOptions,
    variables: Environment,
  ) {
    this.#connection = connection;
    this.#systemd = systemd;
    this.#variables = variables;
  }

  run(args: readonly string[], options?: CancelOptions): Promise<string> {
    return managerAnswer(
      completeSystemdProgram(
        'systemctl',
        [...this.#connection, ...UNATTENDED, ...args],
        this.#systemd,
        this.#variables,
        options,
      ),
    );
  }

  /** Why a program failed: the failure itself when the manager is there, which gives its version to each caller that reaches it. */
  async explain(
    failure: ProgramFailedError,
    options?: CancelOptions,
  ): Promise<SystemdError> {
    try {
      await this.run(['show', '--property=Version'], options);
      return failure;
    } catch (error) {
      if (error instanceof PermissionDeniedError)
        return new PermissionDeniedError(failure);
      if (error instanceof ProgramError)
        return new ManagerUnavailableError(failure);
      throw error;
    }
  }
}

/** Runs a program of systemd that is not systemctl on a manager, and gives its stdout. The connection comes first in its arguments. When the program fails and nobody reaches the manager, this rejects with a ManagerUnavailableError that has the failure of the program. */
export async function askManager(
  program: Exclude<ProgramError['program'], 'systemctl'>,
  connection: Connection,
  args: readonly string[],
  systemd: SystemdOptions,
  options?: CancelOptions,
): Promise<string> {
  try {
    return await runSystemdProgram(
      program,
      [...connection, ...args],
      systemd,
      options,
    );
  } catch (error) {
    if (error instanceof ProgramFailedError)
      throw await new SystemctlProgram(
        connection,
        systemd,
        IN_NO_CHROOT,
      ).explain(error, options);
    throw error;
  }
}

export type SubState =
  | Keys.ServiceSubState
  | Keys.SocketSubState
  | Keys.DeviceSubState
  | Keys.MountSubState
  | Keys.AutomountSubState
  | Keys.SwapSubState
  | Keys.TargetSubState
  | Keys.PathSubState
  | Keys.TimerSubState
  | Keys.SliceSubState
  | Keys.ScopeSubState;

/** A word of systemd 263 that `list-units --state=` can match. The states of unit files, such as `enabled`, match no unit. systemd 259 has no `running-revalidating` and no `refresh-credentials`, and gives no unit for them. */
export type StateWord = Keys.LoadState | Keys.ActiveState | SubState;

export interface UnitFilter {
  types?: readonly [UnitType, ...UnitType[]];
  /** A unit fits when one of its three states is one of these, such as `failed`. */
  states?: readonly [StateWord, ...StateWord[]];
  /** Shell patterns, such as `com.example.*`. */
  patterns?: readonly [string, ...string[]];
}

export interface UnitSummary {
  readonly name: UnitName;
  readonly loadState: Keys.LoadState;
  readonly activeState: Keys.ActiveState;
  readonly subState: string;
  readonly description: string;
}

export type Machine = {
  readonly kind: 'host' | 'container';
  /** The name of a container is what `--machine=` takes. */
  readonly name: string;
} & (
  | {
      readonly state: ReachedState;
      readonly failedUnits: number;
      readonly jobs: number;
    }
  /** systemctl did not reach its manager. */
  | { readonly state: 'unknown' }
);

/** What a manager says of itself. The other two are words of `is-system-running`. */
export type ReachedState = Exclude<SystemState, 'offline' | 'unknown'>;

export type SystemState =
  | 'initializing'
  | 'starting'
  | 'running'
  | 'degraded'
  | 'maintenance'
  | 'stopping'
  | 'offline'
  | 'unknown';

/** An object of `list-units --output=json`. */
interface UnitRow {
  unit: UnitName;
  load: Keys.LoadState;
  active: Keys.ActiveState;
  sub: string;
  description: string;
}

/** An object of `list-machines --output=json`. */
interface MachineRow {
  /** The host has ` (host)` after its name, and no other field tells it. A machine name holds no space. */
  name: string;
  /** `n/a`: systemctl did not reach the manager, and the two counts are 0. */
  state: ReachedState | 'n/a';
  failed: number;
  jobs: number;
}

const REACHED_STATES = {
  initializing: true,
  starting: true,
  running: true,
  degraded: true,
  maintenance: true,
  stopping: true,
} as const satisfies Record<ReachedState, true>;

const SYSTEM_STATES = {
  ...REACHED_STATES,
  offline: true,
  unknown: true,
} as const satisfies Record<SystemState, true>;

/** The states that `is-system-running --wait` waits out (systemctl-is-system-running.c). */
const START_STATES = {
  initializing: true,
  starting: true,
} as const satisfies Partial<Record<SystemState, true>>;

const START_POLL_MS = 50;

const LOAD_STATES = {
  stub: true,
  loaded: true,
  'not-found': true,
  'bad-setting': true,
  error: true,
  merged: true,
  masked: true,
} as const satisfies Record<Keys.LoadState, true>;

const UNIT_COLUMNS: Columns<UnitRow> = {
  unit: isUnitName,
  load: (value) => isWord(LOAD_STATES, value),
  active: (value) => isWord(ACTIVE_STATES, value),
  sub: (value) => typeof value === 'string',
  description: (value) => typeof value === 'string',
};

const MACHINE_COLUMNS: Columns<MachineRow> = {
  name: (value) => typeof value === 'string',
  state: (value) => value === 'n/a' || isWord(REACHED_STATES, value),
  failed: (value) => typeof value === 'number',
  jobs: (value) => typeof value === 'number',
};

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
