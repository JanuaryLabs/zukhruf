import type {
  AutomountProperty,
  AutomountResult,
  AutomountSubState,
  UnitProperty,
} from './directives.generated.ts';
import type { Connection } from './manager.ts';
import type { AbsolutePath, UnitName } from './names.ts';
import type { CancelOptions } from './program.ts';
import {
  type Loaded,
  type NotLoaded,
  knownWord,
  printedPath,
} from './states.ts';
import { type OwnState, StartableUnit } from './unit.ts';

export type AutomountName = UnitName<'automount'>;

export interface LoadedAutomount extends Loaded {
  readonly subState: AutomountSubState;
  readonly result: AutomountResult;
  /** undefined: it has a newline, and `systemctl show` prints `[unprintable]` for it. */
  readonly where: AbsolutePath | undefined;
}

export class Automount<C extends Connection = Connection> extends StartableUnit<
  AutomountName,
  LoadedAutomount,
  UnitProperty | AutomountProperty,
  C
> {
  override async state(
    options?: CancelOptions,
  ): Promise<NotLoaded | LoadedAutomount> {
    return this.readState(
      ['Result', 'Where'],
      options,
      [],
      (facts): OwnState<LoadedAutomount> => ({
        subState: knownWord(AUTOMOUNT_SUB_STATES, 'SubState', facts.SubState),
        result: knownWord(AUTOMOUNT_RESULTS, 'Result', facts.Result),
        where: printedPath('Where', facts.Where),
      }),
    );
  }
}

const AUTOMOUNT_SUB_STATES = {
  dead: true,
  waiting: true,
  running: true,
  failed: true,
} as const satisfies Record<AutomountSubState, true>;

const AUTOMOUNT_RESULTS = {
  success: true,
  resources: true,
  'start-limit-hit': true,
  'mount-start-limit-hit': true,
  unmounted: true,
} as const satisfies Record<AutomountResult, true>;
