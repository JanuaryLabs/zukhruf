import type {
  SliceProperty,
  SliceSubState,
  UnitProperty,
} from './directives.generated.ts';
import type { Connection } from './manager.ts';
import type { UnitName } from './names.ts';
import type { CancelOptions } from './program.ts';
import { type Loaded, type NotLoaded, knownWord } from './states.ts';
import type { RuntimeOptions } from './unit-files.ts';
import {
  type LiveManagedOOM,
  type LiveProperties,
  type OwnState,
  type SliceKillOptions,
  StartableUnit,
} from './unit.ts';
import type { ProcessSignal } from './values.ts';

export type SliceName = UnitName<'slice'>;

export interface LoadedSlice extends Loaded {
  readonly subState: SliceSubState;
}

export class Slice<C extends Connection = Connection> extends StartableUnit<
  SliceName,
  LoadedSlice,
  UnitProperty | SliceProperty,
  C
> {
  override async state(
    options?: CancelOptions,
  ): Promise<NotLoaded | LoadedSlice> {
    return this.readState([], options, [], (facts): OwnState<LoadedSlice> => ({
      subState: knownWord(SLICE_SUB_STATES, 'SubState', facts.SubState),
    }));
  }

  /** Signals each process in the slice. The slice stays active, so `wait` resolves only when somebody stops it. */
  async kill(
    processSignal: ProcessSignal,
    options?: SliceKillOptions,
  ): Promise<void> {
    await this.sendSignal(processSignal, options);
  }

  /** `set-property`: changes the limits of the slice while it runs, and sets all of the call or nothing. */
  override async setProperties(
    properties: LiveProperties<C> & LiveManagedOOM,
    options?: RuntimeOptions,
  ): Promise<void> {
    await this.setLive(properties, options);
  }

  /** Freezes each unit in the slice too. Rejects for a slice that is not active. */
  async freeze(options?: CancelOptions): Promise<void> {
    await this.setFreezer('freeze', options);
  }

  async thaw(options?: CancelOptions): Promise<void> {
    await this.setFreezer('thaw', options);
  }
}

const SLICE_SUB_STATES = {
  dead: true,
  active: true,
} as const satisfies Record<SliceSubState, true>;
