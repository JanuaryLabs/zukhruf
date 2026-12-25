import type {
  PathProperty,
  PathResult,
  PathSubState,
  UnitProperty,
} from './directives.generated.ts';
import type { Connection } from './manager.ts';
import type { UnitName } from './names.ts';
import type { CancelOptions } from './program.ts';
import { type Loaded, type NotLoaded, knownWord } from './states.ts';
import { type OwnState, StartableUnit } from './unit.ts';

export type PathName = UnitName<'path'>;

export interface LoadedPath extends Loaded {
  readonly subState: PathSubState;
  readonly result: PathResult;
}

export class PathUnit<C extends Connection = Connection> extends StartableUnit<
  PathName,
  LoadedPath,
  UnitProperty | PathProperty,
  C
> {
  override async state(
    options?: CancelOptions,
  ): Promise<NotLoaded | LoadedPath> {
    return this.readState(
      ['Result'],
      options,
      [],
      (facts): OwnState<LoadedPath> => ({
        subState: knownWord(PATH_SUB_STATES, 'SubState', facts.SubState),
        result: knownWord(PATH_RESULTS, 'Result', facts.Result),
      }),
    );
  }
}

const PATH_SUB_STATES = {
  dead: true,
  waiting: true,
  running: true,
  failed: true,
} as const satisfies Record<PathSubState, true>;

const PATH_RESULTS = {
  success: true,
  resources: true,
  'start-limit-hit': true,
  'unit-start-limit-hit': true,
  'trigger-limit-hit': true,
} as const satisfies Record<PathResult, true>;
