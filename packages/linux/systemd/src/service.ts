import { constants } from 'node:os';

import type {
  LogLevel,
  ServiceProperty,
  ServiceResult,
  ServiceSubState,
  SignalName,
  UnitProperty,
} from './directives.generated.ts';
import type { Connection, StopOptions, SystemConnection } from './manager.ts';
import type { AbsolutePath, UnitName } from './names.ts';
import type { CancelOptions } from './program.ts';
import {
  type Loaded,
  type NotLoaded,
  knownWord,
  unknownWord,
} from './states.ts';
import { isWord } from './table.ts';
import type { RuntimeOptions } from './unit-files.ts';
import {
  type KillOptions,
  type LiveInterfaces,
  type LiveManagedOOM,
  type LiveProperties,
  type OwnState,
  ProcessUnit,
  type RestartJobMode,
  jobFlags,
} from './unit.ts';
import type { ProcessSignal } from './values.ts';

export type ServiceName = UnitName<'service'>;

/** A realtime signal as systemd prints it, one of `RTMIN+0` to `RTMIN+30`. */
export type CountedSignal = Extract<ProcessSignal, `RTMIN+${string}`>;

/** Not `End` of `@zukhruf/process`, whose signals are those of Node.js: a service can end by a realtime signal. */
export type ServiceExit =
  | { readonly exitCode: number; readonly signal?: undefined }
  | {
      /** systemd counts each realtime signal from RTMIN, also after a `kill()` of `RTMAX-1`. It has no name for 32 and 33. */
      readonly signal: SignalName | CountedSignal | 32 | 33;
      readonly exitCode?: undefined;
    };

export interface LoadedService extends Loaded {
  readonly subState: ServiceSubState;
  /** How the last run ended, in systemd's words. */
  readonly result: ServiceResult;
  /** undefined: no main process now. */
  readonly mainPid: number | undefined;
  /** How the main process of the last start ended. undefined: it runs, or the manager started none since it loaded the unit. A new start clears it. */
  readonly lastExit: ServiceExit | undefined;
}

export interface MountOptions extends CancelOptions {
  /** Absent: the same path as on the machine. */
  destination?: AbsolutePath;
  /** `bind` passes `--read-only`. `mountImage` passes the mount option `ro` instead: with `--read-only` systemd mounts an ext4 image writable, with exit code 0 (probed). `ro` on an image with a GPT partition table is not proved. */
  readOnly?: true;
  /** Makes the folder first. One that it makes in a folder of the machine, such as /run, stays there. Without it, a folder that is missing rejects, and systemd names no cause. */
  mkdir?: true;
}

export class Service<C extends Connection = Connection> extends ProcessUnit<
  ServiceName,
  LoadedService,
  UnitProperty | ServiceProperty,
  C
> {
  override async state(
    options?: CancelOptions,
  ): Promise<NotLoaded | LoadedService> {
    return this.readState(
      ['Result', 'MainPID', 'ExecMainCode', 'ExecMainStatus'],
      options,
      [],
      (facts): OwnState<LoadedService> => ({
        subState: knownWord(SERVICE_SUB_STATES, 'SubState', facts.SubState),
        result: knownWord(SERVICE_RESULTS, 'Result', facts.Result),
        mainPid: facts.MainPID === '0' ? undefined : Number(facts.MainPID),
        lastExit: lastExit(facts.ExecMainCode, Number(facts.ExecMainStatus)),
      }),
    );
  }

  /** A service is the only unit with a main process. */
  override async kill<G extends ProcessSignal>(
    processSignal: G,
    options?: KillOptions<G>,
  ): Promise<void> {
    await this.sendSignal(processSignal, options);
  }

  /** `set-property`: changes the limits of the service while it runs, and sets all of the call or nothing. */
  override async setProperties(
    properties: LiveProperties<C> & LiveInterfaces & LiveManagedOOM,
    options?: RuntimeOptions,
  ): Promise<void> {
    await this.setLive(properties, options);
  }

  /** `reload`: ExecReload=, or the signal of Type=notify-reload. */
  async reload(
    options?: StopOptions & { jobMode?: RestartJobMode },
  ): Promise<void> {
    await this.run('reload', options, jobFlags(options), []);
  }

  async freeze(options?: CancelOptions): Promise<void> {
    await this.setFreezer('freeze', options);
  }

  async thaw(options?: CancelOptions): Promise<void> {
    await this.setFreezer('thaw', options);
  }

  /** `bind`: a path of the machine, inside the mount namespace of the service, until the service stops. The service needs a namespace of its own, such as `PrivateMounts=` gives. Only a system manager does it: "only supported by system manager". */
  async bind(
    this: Service<SystemConnection>,
    source: AbsolutePath,
    options?: MountOptions,
  ): Promise<void> {
    const flags = [
      ...mkdirFlag(options),
      ...(options?.readOnly === true ? ['--read-only'] : []),
    ];
    const paths =
      options?.destination === undefined
        ? [source]
        : [source, options.destination];
    await this.run('bind', options, flags, paths);
  }

  /** `mount-image`: the same for a disk image. */
  async mountImage(
    this: Service<SystemConnection>,
    image: AbsolutePath,
    destination: AbsolutePath,
    options?: Omit<MountOptions, 'destination'>,
  ): Promise<void> {
    await this.run('mount-image', options, mkdirFlag(options), [
      image,
      destination,
      ...(options?.readOnly === true ? ['ro'] : []),
    ]);
  }

  /** `service-log-level`. For a service with BusName= that implements org.freedesktop.LogControl1(5). */
  async logLevel(options?: CancelOptions): Promise<LogLevel> {
    const stdout = await this.run('service-log-level', options, [], []);
    return knownWord(LOG_LEVELS, 'the log level', stdout.trimEnd());
  }

  async setLogLevel(level: LogLevel, options?: CancelOptions): Promise<void> {
    await this.run('service-log-level', options, [], [level]);
  }

  async logTarget(options?: CancelOptions): Promise<string> {
    const stdout = await this.run('service-log-target', options, [], []);
    return stdout.trimEnd();
  }

  async setLogTarget(target: string, options?: CancelOptions): Promise<void> {
    await this.run('service-log-target', options, [], [target]);
  }
}

function mkdirFlag(options?: Pick<MountOptions, 'mkdir'>): readonly string[] {
  return options?.mkdir === true ? ['--mkdir'] : [];
}

/** `ExecMainCode` is the `si_code` of waitid(2): 0 for none, then CLD_EXITED, CLD_KILLED and CLD_DUMPED. */
function lastExit(code: string, status: number): ServiceExit | undefined {
  switch (code) {
    case '0':
      return undefined;
    case '1':
      return { exitCode: status };
    case '2':
    case '3':
      return { signal: signalName(status) };
    default:
      throw unknownWord('ExecMainCode', code);
  }
}

/** The first realtime signal of glibc, which systemd counts from: signal(7). */
const RTMIN = 34;

/** As `signal_to_string()` of systemd. */
function signalName(status: number): Exclude<ServiceExit['signal'], undefined> {
  if (status === 32 || status === 33) return status;
  const counted = `RTMIN+${status - RTMIN}`;
  if (isCountedSignal(counted)) return counted;
  const name = Object.keys(SIGNALS)
    .filter((key) => isWord(SIGNALS, key))
    .find((key) => constants.signals[key] === status);
  if (name === undefined) throw unknownWord('ExecMainStatus', String(status));
  return name;
}

/** The last realtime signal of glibc, 64, is `RTMIN+30`. */
function isCountedSignal(word: string): word is CountedSignal {
  return /^RTMIN\+(?:[12]?\d|30)$/.test(word);
}

const SIGNALS = {
  SIGHUP: true,
  SIGINT: true,
  SIGQUIT: true,
  SIGILL: true,
  SIGTRAP: true,
  SIGABRT: true,
  SIGBUS: true,
  SIGFPE: true,
  SIGKILL: true,
  SIGUSR1: true,
  SIGSEGV: true,
  SIGUSR2: true,
  SIGPIPE: true,
  SIGALRM: true,
  SIGTERM: true,
  SIGSTKFLT: true,
  SIGCHLD: true,
  SIGCONT: true,
  SIGSTOP: true,
  SIGTSTP: true,
  SIGTTIN: true,
  SIGTTOU: true,
  SIGURG: true,
  SIGXCPU: true,
  SIGXFSZ: true,
  SIGVTALRM: true,
  SIGPROF: true,
  SIGWINCH: true,
  SIGIO: true,
  SIGPWR: true,
  SIGSYS: true,
} as const satisfies Record<SignalName, true>;

const SERVICE_SUB_STATES = {
  dead: true,
  condition: true,
  'start-pre': true,
  start: true,
  'start-post': true,
  running: true,
  'running-revalidating': true,
  exited: true,
  'refresh-extensions': true,
  'refresh-credentials': true,
  reload: true,
  'reload-signal': true,
  'reload-notify': true,
  'reload-post': true,
  stop: true,
  'stop-watchdog': true,
  'stop-sigterm': true,
  'stop-sigkill': true,
  'stop-post': true,
  'final-watchdog': true,
  'final-sigterm': true,
  'final-sigkill': true,
  failed: true,
  'dead-before-auto-restart': true,
  'failed-before-auto-restart': true,
  'dead-resources-pinned': true,
  'auto-restart': true,
  'auto-restart-queued': true,
  cleaning: true,
  mounting: true,
} as const satisfies Record<ServiceSubState, true>;

const SERVICE_RESULTS = {
  success: true,
  resources: true,
  protocol: true,
  timeout: true,
  'exit-code': true,
  signal: true,
  'core-dump': true,
  watchdog: true,
  'start-limit-hit': true,
  'oom-kill': true,
  'exec-condition': true,
} as const satisfies Record<ServiceResult, true>;

const LOG_LEVELS = {
  emerg: true,
  alert: true,
  crit: true,
  err: true,
  warning: true,
  notice: true,
  info: true,
  debug: true,
} as const satisfies Record<LogLevel, true>;
