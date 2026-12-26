import type * as Keys from './directives.generated.ts';
import type { TemplateName, UnitName, UnitType } from './names.ts';
import { render } from './render.ts';
import type { UnitFileName } from './unit-files.ts';
import type { ManagerKind } from './values.ts';

/** What an install needs of a unit file. Each class of a unit file gives one, and so can a text from another source. */
export interface UnitFile<M extends ManagerKind = ManagerKind> {
  readonly name: UnitFileName;
  /** The bytes of the file. */
  readonly text: string;
  readonly manager: M;
}

/** A name, the managers that can read the file, and its sections. */
type FileDefinition<N extends string, M extends ManagerKind> = Parameters<
  typeof render
>[0] & {
  readonly name: N;
  readonly manager: M;
};

/** The unit file of one type. Pure: the same keys give the same `text`, whatever their order. */
export abstract class RenderedUnitFile<
  T extends UnitType,
  M extends ManagerKind,
> {
  readonly name: UnitName<T>;
  readonly text: string;
  readonly manager: M;

  constructor(type: T, definition: FileDefinition<UnitName<T>, M>) {
    const { name, manager, ...sections } = definition;
    checkFileName(name, type);
    this.name = name;
    this.text = render(sections);
    this.manager = manager;
  }
}

/** Keys that only the system manager obeys. */
export type Only<M extends ManagerKind, T> = M extends 'system' ? T : unknown;
export type AtLeastOne<T> = {
  [K in keyof T]-?: Required<Pick<T, K>> & Partial<Omit<T, K>>;
}[keyof T];
export type AllOrNone<T> = T | { [K in keyof T]?: never };

/** [Unit]. */
export type UnitSection<M extends ManagerKind> = Keys.UnitKeys<M> &
  Only<M, Keys.SystemUnitKeys>;
/** [Install] of a template. A section with no target and no alias installs nothing, so one is required. */
export type TemplateInstallSection = Keys.InstallKeys &
  AtLeastOne<Pick<Keys.InstallKeys, InstallTarget>>;
/** The same for a unit that is no template. systemd.unit(5) on `DefaultInstance=`: "This option has no effect in non-template unit files." */
export type InstallSection = TemplateInstallSection & {
  DefaultInstance?: never;
};
export type InstallTarget =
  'WantedBy' | 'RequiredBy' | 'UpheldBy' | 'Alias' | 'Also';
/** The two sections that systemd.unit(5) gives to each unit type, for a type that has no template. */
export interface UntemplatedSections<M extends ManagerKind> {
  /** Which managers can read the file. */
  manager: M;
  Unit?: UnitSection<M>;
  Install?: InstallSection;
}
/** The same for a type that can have a template. */
export type CommonSections<M extends ManagerKind> =
  | UntemplatedSections<M>
  | (Omit<UntemplatedSections<M>, 'Install'> & {
      name: TemplateName;
      Install?: TemplateInstallSection;
    });
/**
 * The keys of [Unit] that do nothing in a target, a slice and a device, which have no start limit and never go to a failed state themselves. systemd takes them without a word. A `JobTimeoutAction` works, because the job of any unit can time out, and so does the `OnFailure` of a target: a dependency that fails starts it.
 */
export interface NoFailedState {
  Unit?: {
    FailureAction?: never;
    FailureActionExitStatus?: never;
    StartLimitIntervalSec?: never;
    StartLimitBurst?: never;
    StartLimitAction?: never;
  };
}
/** A slice and a device also take no `OnFailure`. systemd says so: "slice units cannot fail". */
export type NeverFails = NoFailedState & {
  Unit?: { OnFailure?: never; OnFailureJobMode?: never };
};
/**
 * The keys of each unit type that starts processes: systemd.exec(5), systemd.kill(5), systemd.resource-control(5).
 *
 * In a user manager the sandbox keys need a kernel that lets it make user namespaces. Where the sysctl `kernel.apparmor_restrict_unprivileged_userns` is 1, the default of Ubuntu, `PrivateTmp`, `ProtectSystem`, `ProtectHome` and `PrivateNetwork` protect nothing and the service starts without an error; with `BindReadOnlyPaths` or `TemporaryFileSystem` it does not start (226/NAMESPACE). To check: `sysctl kernel.apparmor_restrict_unprivileged_userns`. In the system manager they work.
 *
 * The pairs that `unit_verify_contexts()` of systemd refuses do not compile. `PrivateNetwork: true` with a `NetworkNamespacePath`, and `PrivateIPC: true` with an `IPCNamespacePath`, are a RangeError: systemd takes them and does not say that it ignores the first. systemd also refuses a `WorkingDirectory` below /proc, /sys or /dev in a unit with a mount namespace, such as one with `ProtectSystem`. No type can say that, so `systemd-analyze verify` and an install report it.
 */
export type ProcessKeys<M extends ManagerKind> = Keys.ExecKeys &
  Keys.KillKeys &
  ResourceKeys<M> &
  Only<M, Keys.SystemExecKeys> &
  WorkingDirectoryRule &
  PamRule &
  ManagedUsersRule<M> &
  Only<M, UserNamespaceRule>;
/** The process keys of a socket, a mount and a swap. systemd refuses `true`: "`PrivatePIDs=` setting is only supported for service units. Refusing." It is the one rule of `unit_verify_contexts()` that asks for the unit type. */
export type NonServiceProcessKeys<M extends ManagerKind> = ProcessKeys<M> & {
  PrivatePIDs?: false;
};
/** A dynamic user has no home folder. */
export type WorkingDirectoryRule =
  | { DynamicUser?: false }
  | {
      WorkingDirectory?: Exclude<
        Required<Keys.ExecKeys>['WorkingDirectory'],
        '~'
      >;
    };
/**
 * systemd refuses a PAM session with another `KillMode`. With `PrivatePIDs`, 263 refuses the unit and 259 takes it.
 *
 * `PAMName` needs no `User`. systemd.exec(5) says that it "is otherwise ignored", but 263 and 259 then open the session for the user of the manager (probed). In a user manager that service did not start: 216/GROUP.
 */
export type PamRule =
  | { PAMName?: never }
  | { KillMode?: 'control-group' | 'mixed'; PrivatePIDs?: false };
/** `managed` brings its own users. 263 refuses the unit, and 259 does not know the word and ignores the key. */
export type ManagedUsersRule<M extends ManagerKind> =
  | { PrivateUsers?: Exclude<Keys.PrivateUsers, 'managed'> }
  | ({ DynamicUser?: false; PAMName?: never } & Only<
      M,
      { User?: never; Group?: never }
    >);
/** A unit joins a user namespace or gets a new one. 263 refuses both together, and 259 takes them. */
export type UserNamespaceRule =
  { UserNamespacePath?: never } | { PrivateUsers?: false };
/** The keys of systemd.resource-control(5) that each unit type with a control group obeys. A service, a slice and a scope also have `Keys.ManagedOOMKeys`; a service and a scope also have `Keys.DelegateKeys`. */
export type ResourceKeys<M extends ManagerKind> = Keys.ResourceControlKeys &
  Only<M, Keys.SystemResourceControlKeys>;

/** As `unit_name_is_valid()` of systemd, for a name of one type. A template has a file, so its name is right here. */
export function checkFileName(name: string, type: UnitType): void {
  const suffix = `.${type}`;
  if (
    name.length > 255 ||
    !name.endsWith(suffix) ||
    !/^[\w:.\\-][\w:.\\@-]*$/.test(name.slice(0, -suffix.length))
  )
    throw new RangeError(
      `${JSON.stringify(name)} is not the name of a ${type} file`,
    );
}

/** What systemd reads as a drop-in in `<unit>.d`: a file whose name ends in `.conf` and does not begin with a dot, as `files_add()` of conf-files.c and `hidden_or_backup_file()` have it in 259 and 263. The other names that the second one leaves out, such as those that end in `~`, do not end in `.conf`. A "/" leads to another folder. */
export function isDropInName(name: string): name is DropInId['name'] {
  return /^[^./][^/]*\.conf$/.test(name);
}

export function checkDropInName(name: string): void {
  if (!isDropInName(name))
    throw new RangeError(
      `systemd reads no drop-in with the name ${JSON.stringify(name)}: it ends in ".conf", and has no dot at its start and no "/"`,
    );
}

export interface DropInId {
  /** One unit, a template, each unit whose name starts with `foo-` (`foo-.service`), or each unit of a type (`service`). */
  readonly unit: UnitName | UnitType;
  /** Files are read in the order of their names. */
  readonly name: `${string}.conf`;
}

/** Settings that change a unit of somebody else: `<unit>.d/<name>.conf`. */
export interface DropIn<M extends ManagerKind = ManagerKind> extends DropInId {
  readonly text: string;
  readonly manager: M;
}
