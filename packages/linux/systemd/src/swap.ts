import type {
  SwapProperty,
  SwapResult,
  SwapSubState,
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
import { type OwnState, ProcessUnit } from './unit.ts';

export type SwapName = UnitName<'swap'>;

export interface LoadedSwap extends Loaded {
  readonly subState: SwapSubState;
  readonly result: SwapResult;
  /** A file or a device. `What=LABEL=sw` is `/dev/disk/by-label/sw` here. undefined: it has a newline, and `systemctl show` prints `[unprintable]` for it. */
  readonly what: AbsolutePath | undefined;
}

export class Swap<C extends Connection = Connection> extends ProcessUnit<
  SwapName,
  LoadedSwap,
  UnitProperty | SwapProperty,
  C
> {
  override async state(
    options?: CancelOptions,
  ): Promise<NotLoaded | LoadedSwap> {
    return this.readState(
      ['Result', 'What'],
      options,
      [],
      (facts): OwnState<LoadedSwap> => ({
        subState: knownWord(SWAP_SUB_STATES, 'SubState', facts.SubState),
        result: knownWord(SWAP_RESULTS, 'Result', facts.Result),
        what: printedPath('What', facts.What),
      }),
    );
  }
}

const SWAP_SUB_STATES = {
  dead: true,
  activating: true,
  'activating-done': true,
  active: true,
  deactivating: true,
  'deactivating-sigterm': true,
  'deactivating-sigkill': true,
  failed: true,
  cleaning: true,
} as const satisfies Record<SwapSubState, true>;

const SWAP_RESULTS = {
  success: true,
  resources: true,
  timeout: true,
  'exit-code': true,
  signal: true,
  'core-dump': true,
  'start-limit-hit': true,
} as const satisfies Record<SwapResult, true>;
