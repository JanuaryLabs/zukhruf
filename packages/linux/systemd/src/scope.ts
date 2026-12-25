import type {
  ScopeProperty,
  ScopeResult,
  ScopeSubState,
  UnitProperty,
} from './directives.generated.ts';
import type { Connection, StopOptions } from './manager.ts';
import type { CancelOptions } from './program.ts';
import { type Loaded, type NotLoaded, knownWord } from './states.ts';
import type { ScopeName } from './systemd-run.ts';
import type { RuntimeOptions } from './unit-files.ts';
import {
  type LiveManagedOOM,
  type LiveProperties,
  type OwnState,
  type ScopeKillOptions,
  type StopJobMode,
  UnitView,
  jobFlags,
} from './unit.ts';
import type { ProcessSignal } from './values.ts';

export interface LoadedScope extends Loaded {
  readonly subState: ScopeSubState;
  /** `timeout`: the scope reached `RuntimeMaxSec=`, or a `stop()` had to kill its processes. */
  readonly result: ScopeResult;
}

/** Processes that another program started: systemd.scope(5). Nothing can start it by its name. When its last process ends, the scope is `not-found`, unless it failed. */
export class Scope<C extends Connection = Connection> extends UnitView<
  ScopeName,
  LoadedScope,
  UnitProperty | ScopeProperty,
  C
> {
  override async state(
    options?: CancelOptions,
  ): Promise<NotLoaded | LoadedScope> {
    return this.readState(
      ['Result'],
      options,
      [],
      (facts): OwnState<LoadedScope> => ({
        subState: knownWord(SCOPE_SUB_STATES, 'SubState', facts.SubState),
        result: knownWord(SCOPE_RESULTS, 'Result', facts.Result),
      }),
    );
  }

  async stop(options?: StopOptions & { jobMode?: StopJobMode }): Promise<void> {
    await this.run('stop', options, jobFlags(options), []);
  }

  async kill(
    processSignal: ProcessSignal,
    options?: ScopeKillOptions,
  ): Promise<void> {
    await this.sendSignal(processSignal, options);
  }

  /** `set-property`: changes the limits of the scope while it runs, and sets all of the call or nothing. */
  override async setProperties(
    properties: LiveProperties<C> & LiveManagedOOM,
    options?: RuntimeOptions,
  ): Promise<void> {
    await this.setLive(properties, options);
  }

  async freeze(options?: CancelOptions): Promise<void> {
    await this.setFreezer('freeze', options);
  }

  async thaw(options?: CancelOptions): Promise<void> {
    await this.setFreezer('thaw', options);
  }

  /** systemd forgets a scope that failed only after this. */
  async resetFailed(options?: CancelOptions): Promise<void> {
    await this.run('reset-failed', options, [], []);
  }
}

const SCOPE_SUB_STATES = {
  dead: true,
  'start-chown': true,
  running: true,
  abandoned: true,
  'stop-sigterm': true,
  'stop-sigkill': true,
  failed: true,
} as const satisfies Record<ScopeSubState, true>;

const SCOPE_RESULTS = {
  success: true,
  resources: true,
  timeout: true,
  'oom-kill': true,
} as const satisfies Record<ScopeResult, true>;
