import type {
  MountProperty,
  MountResult,
  MountSubState,
  UnitProperty,
} from './directives.generated.ts';
import type { Connection, StopOptions } from './manager.ts';
import type { AbsolutePath, UnitName } from './names.ts';
import type { CancelOptions } from './program.ts';
import {
  type Loaded,
  type NotLoaded,
  isUnprinted,
  knownWord,
  printedPath,
} from './states.ts';
import type { RuntimeOptions } from './unit-files.ts';
import {
  type LiveInterfaces,
  type LiveProperties,
  type OwnState,
  ProcessUnit,
  type RestartJobMode,
  jobFlags,
} from './unit.ts';

export type MountName = UnitName<'mount'>;

export interface LoadedMount extends Loaded {
  readonly subState: MountSubState;
  /** The result of the last job, so it can be a failure while the mount is active: a `stop` that found the mount busy gives `exit-code`. It is `success` when the device went away, or never came. A `reload()` that fails does not change it: systemd has the property `ReloadResult` for that. */
  readonly result: MountResult;
  /** While mounted: the real device, such as `/dev/vdc`. Else: the text of the file, such as `/dev/disk/by-label/data`. undefined: it has a newline, and `systemctl show` prints `[unprintable]` for it. */
  readonly what: string | undefined;
  /** undefined: it has a newline, and `systemctl show` prints `[unprintable]` for it. */
  readonly where: AbsolutePath | undefined;
}

export class Mount<C extends Connection = Connection> extends ProcessUnit<
  MountName,
  LoadedMount,
  UnitProperty | MountProperty,
  C
> {
  override async state(
    options?: CancelOptions,
  ): Promise<NotLoaded | LoadedMount> {
    return this.readState(
      ['Result', 'What', 'Where'],
      options,
      [],
      (facts): OwnState<LoadedMount> => ({
        subState: knownWord(MOUNT_SUB_STATES, 'SubState', facts.SubState),
        result: knownWord(MOUNT_RESULTS, 'Result', facts.Result),
        what: isUnprinted(facts.What) ? undefined : facts.What,
        where: printedPath('Where', facts.Where),
      }),
    );
  }

  /** `set-property`: changes the limits of the mount while it runs, and sets all of the call or nothing. */
  override async setProperties(
    properties: LiveProperties<C> & LiveInterfaces,
    options?: RuntimeOptions,
  ): Promise<void> {
    await this.setLive(properties, options);
  }

  /** `reload`: mounts again with the options of the file. Rejects for a mount that is not active. */
  async reload(
    options?: StopOptions & { jobMode?: RestartJobMode },
  ): Promise<void> {
    await this.run('reload', options, jobFlags(options), []);
  }
}

const MOUNT_SUB_STATES = {
  dead: true,
  mounting: true,
  'mounting-done': true,
  mounted: true,
  remounting: true,
  unmounting: true,
  'remounting-sigterm': true,
  'remounting-sigkill': true,
  'unmounting-sigterm': true,
  'unmounting-sigkill': true,
  failed: true,
  cleaning: true,
} as const satisfies Record<MountSubState, true>;

const MOUNT_RESULTS = {
  success: true,
  resources: true,
  timeout: true,
  'exit-code': true,
  signal: true,
  'core-dump': true,
  'start-limit-hit': true,
  protocol: true,
} as const satisfies Record<MountResult, true>;
