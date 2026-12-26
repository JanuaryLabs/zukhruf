import type * as Keys from './directives.generated.ts';
import type { UnitName, UnitType } from './names.ts';
import type { TimerName } from './timer.ts';
import {
  type AtLeastOne,
  type CommonSections,
  RenderedUnitFile,
  type UnitFile,
} from './unit-file.ts';
import type {
  CalendarExpression,
  ManagerKind,
  Specified,
  TimeSpan,
} from './values.ts';

/** A timer, from its keys. Pure: the same keys give the same `text`, whatever their order. */
export class TimerFile<M extends ManagerKind>
  extends RenderedUnitFile<'timer', M>
  implements UnitFile<M>
{
  constructor(definition: TimerDefinition<M>) {
    super('timer', definition);
  }
}
export type TimerDefinition<M extends ManagerKind> = CommonSections<M> & {
  name: TimerName;
  Timer: TimerSection;
};
/** With no trigger the manager refuses the unit, so one is required. `WakeSystem` wakes a machine that sleeps from the system manager (probed). A user manager takes it too and has CAP_WAKE_ALARM, but that its timer wakes the machine is not proved. */
export type TimerSection = Omit<
  Keys.TimerKeys,
  Trigger | CalendarOnly | keyof RandomDelay | 'Unit'
> & {
  /**
   * With no Unit, the timer starts the service of its own name. systemd.timer(5) allows no `.timer` here, and systemd takes one without a word.
   *
   * In a template, `` specified`report@%i.service` `` is a service for each instance. systemd ignores a text that does not end in a unit type, and `%n`, says so, and starts the service of the timer's own name: `SystemdAnalyze.verify()` gives its words. It takes `` specified`job@%i` `` for the instance `a.service`, and ignores it for `a`.
   */
  Unit?: UnitName<Exclude<UnitType, 'timer'>> | Specified;
} & RandomDelay &
  (
    | (Partial<OtherTriggers> &
        Pick<Keys.TimerKeys, CalendarOnly> & {
          OnCalendar: readonly [CalendarExpression, ...CalendarExpression[]];
        })
    | ({
        [K in 'OnCalendar' | CalendarOnly]?: never;
      } & AtLeastOne<OtherTriggers>)
  );
/** The keys that systemd.timer(5) gives an effect only with `OnCalendar`. systemd takes them without it, and says nothing. `Persistent` starts the unit at once when a time passed while the timer was not active. */
type CalendarOnly = 'Persistent' | 'RandomizedOffsetSec' | 'DeferReactivation';
/** systemd.timer(5) on `FixedRandomDelay=`: it "has an effect only if `RandomizedDelaySec=` is not 0". systemd does not say so when it loads the unit. The pair is first, because TypeScript explains an error of a timer by the last member. */
export type RandomDelay =
  | { FixedRandomDelay: boolean; RandomizedDelaySec: TimeSpan }
  | { FixedRandomDelay?: false; RandomizedDelaySec?: TimeSpan };
type Trigger = Extract<keyof Keys.TimerKeys, `On${string}`>;
/** `true` only: `false` is no trigger. */
type OtherTriggers = Pick<
  Keys.TimerKeys,
  Exclude<Trigger, 'OnCalendar' | 'OnClockChange' | 'OnTimezoneChange'>
> & { OnClockChange?: true; OnTimezoneChange?: true };
