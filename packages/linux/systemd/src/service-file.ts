import type * as Keys from './directives.generated.ts';
import type { ServiceName } from './service.ts';
import {
  type AllOrNone,
  type AtLeastOne,
  type CommonSections,
  type Only,
  type ProcessKeys,
  RenderedUnitFile,
  type UnitFile,
  type UnitSection,
} from './unit-file.ts';
import type {
  Command,
  EmergencyAction,
  FiniteTimeSpan,
  ManagerKind,
  Path,
  ProcessSignal,
  Text,
  TimeSpan,
} from './values.ts';

/** A service, from its keys. Pure: the same keys give the same `text`, whatever their order. The order inside a list stays, also of the `data` of `StandardInput`. */
export class ServiceFile<M extends ManagerKind>
  extends RenderedUnitFile<'service', M>
  implements UnitFile<M>
{
  constructor(definition: ServiceDefinition<M>) {
    super('service', {
      ...definition,
      Service: commandLists(definition.Service),
    });
  }
}
export type ServiceDefinition<M extends ManagerKind> = CommonSections<M> & {
  name: ServiceName;
} & (
    | { Service: ServiceSection<M> }
    /** No program: the service only asks for its SuccessAction=. systemd refuses `none` here. */
    | {
        Unit: UnitSection<M> & {
          SuccessAction: Exclude<EmergencyAction<M>, 'none'>;
        };
        Service: ServiceKeys<M> &
          OtherTypes & { Type: 'oneshot'; ExecStart?: never };
      }
  );
export type ServiceSection<M extends ManagerKind> = ServiceKeys<M> &
  ServiceProcess;
/**
 * The keys of [Service] that go with each `Type`, and those that go in pairs.
 *
 * `PIDFile` has an effect with each `Type`: when the main process ends, systemd takes the process of the file as the new one, and it removes the file after a stop.
 */
export type ServiceKeys<M extends ManagerKind> = Omit<
  Keys.ServiceKeys,
  | 'Type'
  | 'ExecStart'
  | 'Restart'
  | 'ExitType'
  | 'RuntimeMaxSec'
  | 'RuntimeRandomizedExtraSec'
  | 'RestartSteps'
  | 'RestartMaxDelaySec'
  | 'RestartRandomizedDelaySec'
  | 'RefreshOnReload'
  | keyof OtherTypes
  | 'USBFunctionDescriptors'
  | 'USBFunctionStrings'
> &
  ProcessKeys<M> &
  Keys.ManagedOOMKeys &
  Keys.DelegateKeys &
  Only<M, Keys.SystemServiceKeys> &
  RefreshOnReload &
  AllOrNone<RestartBackoff> &
  AllOrNone<{ USBFunctionDescriptors: Path; USBFunctionStrings: Path }> & {
    /** systemd.service(5). Since 262. */
    RestartRandomizedDelaySec?: FiniteTimeSpan;
  };
/** The delay grows from `RestartSec` to `RestartMaxDelaySec`. With a `RestartSec` of 0, systemd ignores both keys. */
export interface RestartBackoff {
  /** A whole number above 0. */
  RestartSteps: number;
  /**
   * Longer than `RestartSec`. systemd lowers a longer `RestartSec` to it and says so. When the two are equal it ignores `RestartSteps` with no message, so that is a RangeError.
   *
   * With no `RestartSec`, the first delay is the `DefaultRestartSec=` of the manager, and nothing compares the two.
   */
  RestartMaxDelaySec: FiniteTimeSpan;
}
/** systemd.service(5). Since 260. */
export type RefreshOnReload =
  | {
      /** With `credentials` and no credential, systemd 263 goes on and prints "no credentials are in use. The credentials tree will be masked which blocks further refreshing." */
      RefreshOnReload?:
        | boolean
        | readonly ['credentials']
        | BothResources
        | { readonly deny: readonly ['extensions'] | BothResources };
    }
  | (AtLeastOne<
      Pick<Keys.ExecKeys, 'ExtensionDirectories' | 'ExtensionImages'>
    > & {
      /** Extensions alone. systemd refreshes only one whose path has a version to pick, such as `/srv/tools.raw.v`, and prints "Ignoring" when there is none: systemd.v(7). */
      RefreshOnReload:
        readonly ['extensions'] | { readonly deny: readonly ['credentials'] };
    });
/** The same as `true`: each resource that the service has. */
type BothResources =
  | readonly ['extensions', 'credentials']
  | readonly ['credentials', 'extensions'];
/** The keys that one `Type` uses, for each of the others. systemd takes them there without a word. */
interface OtherTypes {
  /** systemd.service(5): "This option is ignored unless `Type=forking` is set and `PIDFile=` is unset". */
  GuessMainPID?: never;
  /** systemd.service(5): "This option has no effect unless `Type=notify-reload` is used". */
  ReloadSignal?: never;
}
/** The rules that systemd refuses a service for, and the keys that only one `Type` uses. */
export type ServiceProcess =
  | (OtherTypes & {
      Type: 'oneshot';
      Restart?: 'no' | RestartAfterFailure;
      ExitType?: 'main';
    } &
      /** Run one after the other. */
      (
        | { ExecStart: Commands }
        | { ExecStart?: never; ExecStop: Commands; RemainAfterExit: true }
      ))
  | (LongRunning &
      OtherTypes & {
        Type: 'simple' | 'exec' | 'notify' | 'notify-reload' | 'idle';
      })
  | (LongRunning &
      Pick<OtherTypes, 'GuessMainPID'> & {
        Type: 'notify-reload';
        ReloadSignal: ProcessSignal;
      })
  | (LongRunning &
      Pick<OtherTypes, 'ReloadSignal'> & {
        Type: 'forking';
        PrivatePIDs?: false;
        /** systemd.service(5): it is ignored with a `PIDFile`. */
        GuessMainPID?: boolean;
      })
  | (LongRunning & OtherTypes & { Type: 'dbus'; BusName: Text });
export type Commands = readonly [Command, ...Command[]];
type LongRunning = {
  ExecStart: Command;
  Restart?: Keys.ServiceRestart;
  ExitType?: Keys.ServiceExitType;
} & (
  | { RuntimeMaxSec: FiniteTimeSpan; RuntimeRandomizedExtraSec: TimeSpan }
  | { RuntimeMaxSec?: TimeSpan; RuntimeRandomizedExtraSec?: never }
);
export type RestartAfterFailure =
  'on-failure' | 'on-abnormal' | 'on-watchdog' | 'on-abort';

/** The renderer takes a list of commands, and only a oneshot service has more than one. */
function commandLists(
  service: ServiceProcess | { Type: 'oneshot'; ExecStart?: never },
): object {
  return service.Type === 'oneshot'
    ? service
    : { ...service, ExecStart: [service.ExecStart] };
}
