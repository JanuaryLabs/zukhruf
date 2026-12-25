import type {
  DeviceProperty,
  DeviceSubState,
  UnitProperty,
} from './directives.generated.ts';
import type { Connection } from './manager.ts';
import type { AbsolutePath, UnitName } from './names.ts';
import type { CancelOptions } from './program.ts';
import { type Loaded, type NotLoaded, knownPath, knownWord } from './states.ts';
import { type OwnState, UnitView } from './unit.ts';

export type DeviceName = UnitName<'device'>;

export interface LoadedDevice extends Loaded {
  readonly subState: DeviceSubState;
  /** undefined: the device is not there. */
  readonly sysfsPath: AbsolutePath | undefined;
}

/** A device of the kernel: systemd.device(5). It comes and goes with the hardware. systemd has each name `loaded`, also one of no device. No verbs: a `start` waits until the device appears, and a `stop` until it goes. */
export class Device<C extends Connection = Connection> extends UnitView<
  DeviceName,
  LoadedDevice,
  UnitProperty | DeviceProperty,
  C
> {
  override async state(
    options?: CancelOptions,
  ): Promise<NotLoaded | LoadedDevice> {
    return this.readState(
      ['SysFSPath'],
      options,
      [],
      (facts): OwnState<LoadedDevice> => ({
        subState: knownWord(DEVICE_SUB_STATES, 'SubState', facts.SubState),
        // No [unprintable] here: the kernel gives no name in sysfs a newline, so such a word rejects.
        sysfsPath:
          facts.SysFSPath === ''
            ? undefined
            : knownPath('SysFSPath', facts.SysFSPath),
      }),
    );
  }
}

const DEVICE_SUB_STATES = {
  dead: true,
  tentative: true,
  plugged: true,
} as const satisfies Record<DeviceSubState, true>;
