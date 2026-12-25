import type {
  TimerProperty,
  TimerResult,
  TimerSubState,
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
import { type OwnState, StartableUnit } from './unit.ts';

export type TimerName = UnitName<'timer'>;

export interface LoadedTimer extends Loaded {
  readonly subState: TimerSubState;
  readonly result: TimerResult;
  readonly nextElapse: NextElapse;
  /** On the wall clock of the machine of the manager. A timer with `Persistent=true` can have the time of its first start here, though it never started its unit. undefined: it did not start its unit since the manager loaded it. */
  readonly lastTrigger: Temporal.Instant | undefined;
}

/** When a timer comes next, on the two clocks that systemd has for it. A timer with both kinds of trigger has both, and the first that comes starts the unit. Both undefined: the timer does not run, no time is left, or its unit runs now (`subState` is `running`). */
export interface NextElapse {
  /** Of `OnCalendar`: on the wall clock of the machine of the manager. */
  readonly calendar: Temporal.Instant | undefined;
  /** Of `OnBootSec` and its kind: the reading of CLOCK_MONOTONIC on the machine of the manager, which begins at about 0 when that machine boots. It is no wall clock time: systemctl would make one with the clock of the machine that asks, and over `--host` that is wrong. */
  readonly monotonic: Temporal.Duration | undefined;
}

export class Timer<C extends Connection = Connection> extends StartableUnit<
  TimerName,
  LoadedTimer,
  UnitProperty | TimerProperty,
  C
> {
  override async state(
    options?: CancelOptions,
  ): Promise<NotLoaded | LoadedTimer> {
    return this.readState(
      [
        'Result',
        'NextElapseUSecRealtime',
        'NextElapseUSecMonotonic',
        'LastTriggerUSec',
      ],
      options,
      ['--timestamp=us+utc'],
      (facts): OwnState<LoadedTimer> => ({
        subState: knownWord(TIMER_SUB_STATES, 'SubState', facts.SubState),
        result: knownWord(TIMER_RESULTS, 'Result', facts.Result),
        nextElapse: {
          calendar: instant(
            'NextElapseUSecRealtime',
            facts.NextElapseUSecRealtime,
          ),
          monotonic: duration(
            'NextElapseUSecMonotonic',
            facts.NextElapseUSecMonotonic,
          ),
        },
        lastTrigger: instant('LastTriggerUSec', facts.LastTriggerUSec),
      }),
    );
  }

  /** `clean --what=state`: forgets when the timer last ran. For a timer that is stopped and has `Persistent=true`; another one rejects. */
  async cleanState(options?: CancelOptions): Promise<void> {
    await this.run('clean', options, ['--what=state'], []);
  }
}

/** `Fri 2026-12-25 03:04:05.678901 UTC`, as `--timestamp=us+utc` prints it. */
function instant(property: string, text: string): Temporal.Instant | undefined {
  if (text === '') return undefined;
  const [, day, time] =
    /^[A-Z][a-z]{2} ([\d-]+) ([\d:.]+) UTC$/.exec(text) ?? [];
  if (day === undefined || time === undefined)
    throw unknownWord(property, text);
  return Temporal.Instant.from(`${day}T${time}Z`);
}

/** The units of systemd.time(7) in microseconds: a year has 365.25 days, and a month is the twelfth of it. */
const MICROSECONDS = new Map([
  ['y', 31_557_600_000_000],
  ['month', 2_629_800_000_000],
  ['w', 604_800_000_000],
  ['d', 86_400_000_000],
  ['h', 3_600_000_000],
  ['min', 60_000_000],
  ['s', 1_000_000],
  ['ms', 1000],
  ['us', 1],
]);

/** A span such as `3d 10h 12min 12.566766s`. `0` is a timer with no such trigger, and `infinity` one with no time left. */
function duration(
  property: string,
  text: string,
): Temporal.Duration | undefined {
  if (text === '' || text === '0' || text === 'infinity') return undefined;
  const microseconds = text.split(' ').reduce((sum, part) => {
    const [, amount, unit] = /^([\d.]+)([a-z]+)$/.exec(part) ?? [];
    const size = unit === undefined ? undefined : MICROSECONDS.get(unit);
    if (size === undefined) throw unknownWord(property, text);
    return sum + Math.round(Number(amount) * size);
  }, 0);
  return Temporal.Duration.from({ microseconds }).round({
    largestUnit: 'hours',
  });
}

const TIMER_SUB_STATES = {
  dead: true,
  waiting: true,
  running: true,
  elapsed: true,
  failed: true,
} as const satisfies Record<TimerSubState, true>;

const TIMER_RESULTS = {
  success: true,
  resources: true,
  'start-limit-hit': true,
} as const satisfies Record<TimerResult, true>;
