import type {
  ErrorName,
  SignalName,
  StandardInputLines,
  SystemCall,
} from './directives.generated.ts';
import type { AbsolutePath } from './names.ts';

/** 'system': a key in the file works only in the system manager. */
export type ManagerKind = 'any' | 'system';

/** A text with specifiers of systemd.unit(5). The package exports the type only: `specified` is the one way to get a value. */
export class Specified {
  readonly #text: string;
  constructor(text: string) {
    this.#text = text;
  }
  get text(): string {
    return this.#text;
  }
}

/**
 * The words of the template are systemd's, so `%h` is the home folder. Each `${value}` is literal.
 *
 * A `%` at the end of a word is a RangeError, because it would make a specifier with the value after it. systemd ignores the text when it has no specifier of that letter, and says so.
 */
export function specified(
  words: TemplateStringsArray,
  ...literals: readonly string[]
): Specified {
  if (words.some((word) => word.replaceAll('%%', '').endsWith('%')))
    throw new RangeError('a "%" at the end is no specifier. A literal % is %%');
  return new Specified(String.raw({ raw: words }, ...literals.map(literal)));
}

/** The text for a key that expands specifiers, as systemd reads it back. */
export function literal(text: string): string {
  return text.replaceAll('%', '%%');
}

/** A calendar event expression of systemd.time(7) that systemd accepted. The package exports the type only, so `SystemdAnalyze.calendar()` is the one way to get a value. */
export class CalendarExpression {
  readonly #text: string;
  /** As systemd writes it: `Mon 9:00` is `Mon *-*-* 09:00:00`. */
  readonly normalized: string;
  constructor(text: string, normalized: string) {
    this.#text = text;
    this.normalized = normalized;
  }
  get text(): string {
    return this.#text;
  }
}

/** A time span that systemd accepted. The package exports the type only. */
export class TimeSpanExpression {
  readonly #text: string;
  readonly microseconds: bigint;
  constructor(text: string, microseconds: bigint) {
    this.#text = text;
    this.microseconds = microseconds;
  }
  get text(): string {
    return this.#text;
  }
}

/** For a key that expands specifiers. A plain string is literal: its `%` becomes `%%`. A key that expands none takes a `string`, and its `%` stays. */
export type Text = string | Specified;
export type Path = AbsolutePath | Specified;

/** Seconds, or a number with one unit of systemd.time(7), or a longer text that systemd accepted. */
export type TimeSpan =
  | number
  | `${number}${'us' | 'ms' | 's' | 'min' | 'h' | 'd' | 'w' | 'month' | 'y'}`
  | 'infinity'
  | TimeSpanExpression;
/** For a key that systemd ignores with `infinity`. A `TimeSpanExpression` can still be infinite: systemd then says that it ignores the key. */
export type FiniteTimeSpan = Exclude<TimeSpan, 'infinity'>;
export type NanosecondSpan = TimeSpan | `${number}ns`;
/** Bytes, or a number with a unit of 1024. The four limits of a device, `IOReadBandwidthMax`, `IOWriteBandwidthMax`, `IOReadIOPSMax` and `IOWriteIOPSMax`, read a unit as 1000. */
export type Size = number | `${number}${'K' | 'M' | 'G' | 'T' | 'P' | 'E'}`;
export type Percent = `${number}%`;
export type NumberRange = number | `${number}-${number}`;
export type From0To19 =
  | 0
  | 1
  | 2
  | 3
  | 4
  | 5
  | 6
  | 7
  | 8
  | 9
  | 10
  | 11
  | 12
  | 13
  | 14
  | 15
  | 16
  | 17
  | 18
  | 19;
export type From0To30 =
  From0To19 | 20 | 21 | 22 | 23 | 24 | 25 | 26 | 27 | 28 | 29 | 30;
/** The only signals that carry a value. */
export type RealtimeSignal = `${'RTMIN+' | 'RTMAX-'}${From0To30}`;
/** systemd reads a number with a leading 0 as octal, so each realtime signal has its own word here. */
export type ProcessSignal = SignalName | number | RealtimeSignal;
/** One value for the soft and the hard limit, or one for each. */
export type ResourceLimit<T> = T | { readonly soft: T; readonly hard: T };
/** `'+5'` and `-5` are nice levels, from -20 to 19. A number with no sign is the limit of the kernel, from 0 to 40. systemd takes no `infinity` here. */
export type NiceLimit = ResourceLimit<number | `+${From0To19}`>;
/** What is allowed, or `deny`: everything but the list. */
export type AllowOrDeny<T> =
  readonly [T, ...T[]] | { readonly deny: readonly [T, ...T[]] };
/** A denied call can have an error of its own. systemd refuses one for an allowed call. */
export type SystemCallFilter =
  | readonly [SystemCall, ...SystemCall[]]
  | { readonly deny: readonly [DeniedCall, ...DeniedCall[]] };
export type DeniedCall =
  | SystemCall
  | { readonly call: SystemCall; readonly error: ErrorName | 'kill' };
export type AddressFamily = `AF_${string}`;
/** A check of [Unit]. `not` turns it around. Of all checks with `any`, one must pass. */
export type Condition<T> =
  T | { readonly value: T; readonly not?: true; readonly any?: true };
export type Compared<T> = {
  readonly is: '<' | '<=' | '=' | '!=' | '>=' | '>';
  readonly than: T;
};
/** What systemd does with the machine. In a user manager only the two `exit` words work. */
export type EmergencyAction<M extends ManagerKind> =
  | 'none'
  | 'exit'
  | 'exit-force'
  | (M extends 'system'
      ? | `${'reboot' | 'poweroff' | 'halt'}${'' | '-force' | '-immediate'}`
        | `${'soft-reboot' | 'kexec'}${'' | '-force'}`
      : never);
export interface OptionalPath {
  readonly path: Path;
  readonly ignoreMissing: true;
}
export interface NamespacePath {
  readonly path: Path;
  readonly ignoreMissing?: true;
  /** Under RootDirectory= or RootImage=, not under the root of the machine. */
  readonly inRoot?: true;
}
export interface BindPath {
  readonly source: Path;
  readonly destination: Path;
  readonly ignoreMissing?: true;
  /** Without the mounts below it. */
  readonly recursive?: false;
}
export interface Image {
  readonly source: Path;
  /** Absent for an extension image, which has no place of its own. */
  readonly destination?: Path;
  readonly ignoreMissing?: true;
  /** The mount options of each partition, such as `ro,nosuid`. */
  readonly options?: Readonly<Partial<Record<Partition, string>>>;
}
/** The partitions of an image, as systemd.exec(5) names them. An image with no partitions is its `root`. */
export type Partition =
  'root' | 'usr' | 'home' | 'srv' | 'esp' | 'xbootldr' | 'tmp' | 'var';
export interface TemporaryFileSystem {
  readonly path: Path;
  /** Of tmpfs, such as `mode=0700,size=50%`. systemd expands no specifier here. */
  readonly options: string;
}
export interface ExecDirectory {
  /** Below the folder of its kind, such as /var/lib. */
  readonly path: Text;
  readonly symlink?: Text;
  readonly readOnly?: true;
}

/** A text alone is a folder with only a path. */
export function asExecDirectory<T extends ExecDirectory>(
  value: string | T,
):
  | T
  | {
      readonly path: string;
      readonly symlink?: never;
      readonly readOnly?: never;
    } {
  return typeof value === 'string' ? { path: value } : value;
}

/** A folder below /etc. systemd ignores one that has a symlink. */
export interface ConfigurationFolder {
  readonly path: Text;
  readonly symlink?: never;
  readonly readOnly?: true;
}
/** With no path, systemd takes the credential of that name that it received itself. */
export type Credential = string | { readonly id: string; readonly path: Path };
export interface OpenFile {
  /** systemd expands no specifier here. */
  readonly path: AbsolutePath;
  readonly name?: string;
  readonly mode?: 'read-only' | 'append' | 'truncate';
  readonly graceful?: true;
}
export interface DeviceAccess {
  readonly device:
    AbsolutePath | `char-${string}` | `block-${string}` | 'char-*' | 'block-*';
  readonly access: 'r' | 'w' | 'm' | 'rw' | 'rm' | 'wm' | 'rwm';
}
export interface DeviceValue<T> {
  readonly device: AbsolutePath;
  readonly value: T;
}
export type AddressPrefix =
  | 'any'
  | 'localhost'
  | 'link-local'
  | 'multicast'
  | `${string}.${string}`
  | `${string}:${string}`;
export type SocketBind =
  | 'any'
  | {
      readonly family?: 'ipv4' | 'ipv6';
      readonly protocol?: 'tcp' | 'udp';
      readonly ports?: number | `${number}-${number}`;
    };
/** As `socket_address_parse()` of systemd reads it, in 259 and 263. */
export type SocketAddress =
  /** A port of each address of the machine. */
  | number
  /** IPv4, such as `127.0.0.1:80`. */
  | `${string}:${number}`
  /** IPv6, such as `[::1]:80`. The name or the number of an interface comes at the end: `[fe80::1]:80%eth0`. */
  | `[${string}]:${number}${'' | `%${string}`}`
  /** The number of a virtual machine and a port. With no number, each: `vsock::80`. The key says the type of the socket: systemd also takes `vsock-dgram:` and its kind, and drops that word without a message. */
  | `vsock:${string}:${number}`
  /** A name in the abstract namespace. */
  | `@${string}`;
export interface NftSet {
  readonly source: 'cgroup' | 'user' | 'group';
  readonly family: 'arp' | 'bridge' | 'inet' | 'ip' | 'ip6' | 'netdev';
  readonly table: string;
  readonly set: string;
}
export interface BpfProgram {
  readonly type: string;
  readonly path: AbsolutePath;
}
export type DocumentationUri =
  `${'http' | 'https' | 'file' | 'info' | 'man'}:${string}`;
/** Exactly one member of T, such as one directive with its value. */
export type Line<T> = {
  [K in keyof T]: { readonly [P in K]: T[P] } & {
    readonly [P in Exclude<keyof T, K>]?: never;
  };
}[keyof T];
/** Lines of several directives that fill one list of systemd, in their order. */
export type Lines<T> = readonly [Line<T>, ...Line<T>[]];
export type ServiceInput =
  | 'null'
  | 'tty'
  | 'tty-force'
  | 'tty-fail'
  /** Newer than systemd 260. */
  | 'tty-graceful'
  | 'socket'
  | `fd:${string}`
  | { readonly file: Path; readonly data?: never }
  /** The program reads these, joined. systemd ends each text with a newline, and adds nothing to data. */
  | { readonly data: Lines<StandardInputLines>; readonly file?: never };
export type ServiceOutput =
  | 'inherit'
  | 'null'
  | 'tty'
  | 'journal'
  | 'kmsg'
  | 'journal+console'
  | 'kmsg+console'
  | 'socket'
  | `fd:${string}`
  | Line<{ file: Path; append: Path; truncate: Path }>;

/** The program and its arguments. Each word reaches the program as it is written here. */
export type Command =
  readonly [program: Program, ...args: Word[]] | ExecCommand;
/** A name with no slash is looked up in ExecSearchPath=, or in the folders that systemd was built with. systemd refuses a unit whose program has a quote, `\`, `*`, `?` or `[` in its path. */
export type Program = Path | { readonly search: string };
export type Word =
  | Text
  | Line<{
      /** `${NAME}`: one argument. */
      variable: string;
      /** `$NAME`: split at spaces, so none or more arguments. */
      variables: string;
    }>;
/** A command with the prefixes of systemd.service(5). */
export type ExecCommand = {
  /** `-`: a failure counts as success. */
  readonly ignoreFailure?: true;
  /** `+`: no restriction of the unit. `!`: only User= and its kind are not applied. */
  readonly privileges?: 'full' | 'keep-user';
} & (
  | {
      readonly command: readonly [program: Program, ...args: Word[]];
      /** `@`: the name that the program sees as its own. */
      readonly argv0?: Text;
    }
  /** `|`: the shell of User= runs the script, so its quotes and its `$` are the shell's. With no script: the shell itself. */
  | {
      readonly shell: 'login' | 'plain';
      readonly script?: Text;
      readonly command?: never;
      readonly argv0?: never;
    }
);
