import type {
  SocketProperty,
  SocketResult,
  SocketSubState,
  UnitProperty,
} from './directives.generated.ts';
import type { Connection } from './manager.ts';
import type { UnitName } from './names.ts';
import type { CancelOptions } from './program.ts';
import {
  type Loaded,
  type NotLoaded,
  knownWord,
  unknownWord,
} from './states.ts';
import type { RuntimeOptions } from './unit-files.ts';
import {
  type LiveInterfaces,
  type LiveProperties,
  type OwnState,
  ProcessUnit,
} from './unit.ts';

export type SocketName = UnitName<'socket'>;

export interface LoadedSocket extends Loaded {
  readonly subState: SocketSubState;
  readonly result: SocketResult;
  readonly listen: readonly {
    /** Such as `Stream`, `Datagram` or `FIFO`. */
    readonly type: string;
    /** As systemd prints it. The path of a Unix socket has C escapes: `ü` is `\303\274`. */
    readonly address: string;
  }[];
  /** The connections of a socket with `Accept=yes`. `refused` counts those above `MaxConnections=`. */
  readonly connections: {
    readonly open: number;
    readonly accepted: number;
    readonly refused: number;
  };
}

export class Socket<C extends Connection = Connection> extends ProcessUnit<
  SocketName,
  LoadedSocket,
  UnitProperty | SocketProperty,
  C
> {
  override async state(
    options?: CancelOptions,
  ): Promise<NotLoaded | LoadedSocket> {
    return this.readState(
      ['Result', 'Listen', 'NConnections', 'NAccepted', 'NRefused'],
      options,
      [],
      (facts): OwnState<LoadedSocket> => ({
        subState: knownWord(SOCKET_SUB_STATES, 'SubState', facts.SubState),
        result: knownWord(SOCKET_RESULTS, 'Result', facts.Result),
        listen: facts.Listen.split('\n').map(listener),
        connections: {
          open: Number(facts.NConnections),
          accepted: Number(facts.NAccepted),
          refused: Number(facts.NRefused),
        },
      }),
    );
  }

  /** `set-property`: changes the limits of the socket while it runs, and sets all of the call or nothing. */
  override async setProperties(
    properties: LiveProperties<C> & LiveInterfaces,
    options?: RuntimeOptions,
  ): Promise<void> {
    await this.setLive(properties, options);
  }
}

/** `127.0.0.1:80 (Stream)`. A path can have parentheses too, so the type is the last pair. */
function listener(line: string): LoadedSocket['listen'][number] {
  const [, address, type] = /^(.+) \((\w+)\)$/.exec(line) ?? [];
  if (address === undefined || type === undefined)
    throw unknownWord('Listen', line);
  return { type, address };
}

const SOCKET_SUB_STATES = {
  dead: true,
  'start-pre': true,
  'start-open': true,
  'start-chown': true,
  'start-post': true,
  listening: true,
  deferred: true,
  running: true,
  'stop-pre': true,
  'stop-pre-sigterm': true,
  'stop-pre-sigkill': true,
  'stop-post': true,
  'final-sigterm': true,
  'final-sigkill': true,
  failed: true,
  cleaning: true,
} as const satisfies Record<SocketSubState, true>;

const SOCKET_RESULTS = {
  success: true,
  resources: true,
  timeout: true,
  'exit-code': true,
  signal: true,
  'core-dump': true,
  'start-limit-hit': true,
  'trigger-limit-hit': true,
  'service-start-limit-hit': true,
} as const satisfies Record<SocketResult, true>;
