import type { TargetSubState, UnitProperty } from './directives.generated.ts';
import type { Connection } from './manager.ts';
import type { CancelOptions } from './program.ts';
import { type Loaded, type NotLoaded, knownWord } from './states.ts';
import type { TargetName } from './unit-files.ts';
import { type OwnState, StartableUnit } from './unit.ts';

export interface LoadedTarget extends Loaded {
  readonly subState: TargetSubState;
}

export class Target<C extends Connection = Connection> extends StartableUnit<
  TargetName,
  LoadedTarget,
  UnitProperty,
  C
> {
  override async state(
    options?: CancelOptions,
  ): Promise<NotLoaded | LoadedTarget> {
    return this.readState([], options, [], (facts): OwnState<LoadedTarget> => ({
      subState: knownWord(TARGET_SUB_STATES, 'SubState', facts.SubState),
    }));
  }
}

const TARGET_SUB_STATES = {
  dead: true,
  active: true,
} as const satisfies Record<TargetSubState, true>;
