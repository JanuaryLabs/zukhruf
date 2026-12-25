import {
  type Encoder,
  type ExecKeys,
  type Join,
  KINDS,
  type Kind,
  type KindValues,
  type ListenLines,
  SECTIONS,
  type ServiceKeys,
  type SocketKeys,
  UNESCAPED,
} from './directives.generated.ts';
import type { Families } from './drop-in-file.ts';
import {
  type Command,
  type Compared,
  type Image,
  type NanosecondSpan,
  type Path,
  type Program,
  type SocketAddress,
  Specified,
  type Text,
  type TimeSpan,
  type Word,
  asExecDirectory,
  literal,
} from './values.ts';

type Section = keyof typeof SECTIONS;

/** The type of the keys that each encoder writes, from the table of the kinds. */
export type Encoded<E extends Encoder> = {
  [K in Kind]: (typeof KINDS)[K]['encoder'] extends E ? KindValues[K] : never;
}[Kind];
/**
 * The text after `Key=`, or the text of each line of a key that has more than one. EMPTY is
 * `Key=`, for the few keys where the empty value says something else than "not set".
 */
export type Written = string | readonly string[] | typeof EMPTY;
export const EMPTY = Symbol('Key=');

/** Such as U+FFFE: UTF-8 can write it, and systemd takes it for no UTF-8. */
const NONCHARACTER = /\p{Noncharacter_Code_Point}/u;

/**
 * The text of a unit file. The sections come in one order. The keys come by name,
 * `DefaultInstance` first, so the same keys give the same text. For the keys where a later line
 * changes an earlier one, this order gives the more specific key the last word.
 *
 * What systemd reports itself when it loads the unit is written, and `SystemdAnalyze.verify()` gives its words. A RangeError here is for a value that systemd loses or changes with no message, or for a start that fails with an error that names no key.
 */
export function render(sections: Sections): string {
  return fileText(sections, inUnitFile);
}

/** The same for a drop-in. A list there adds to one that the package cannot see, so no check of several keys judges it. After a `reset` the list is whole. */
export function renderDropIn(sections: Sections): string {
  return fileText(sections, inDropIn);
}
type Sections = Readonly<Partial<Record<Section, object>>>;

function fileText(sections: Sections, isWhole: IsWhole): string {
  const { Unit, Install, ...others } = sections;
  const blocks = Object.entries({ Unit, ...others, Install }).flatMap(
    ([name, keys]) => {
      if (!isSection(name))
        throw new RangeError(`systemd has no section [${name}]`);
      return keys === undefined
        ? []
        : [[`[${name}]`, ...sectionLines(name, keys, isWhole)].join('\n')];
    },
  );
  // systemd takes a file with no byte for a mask of the unit.
  return blocks.length === 0 ? '[Unit]\n' : `${blocks.join('\n\n')}\n`;
}

function isSection(name: string): name is Section {
  return Object.hasOwn(SECTIONS, name);
}

/** Whether a value, with no reset around it, is all that the unit has for its key. */
type IsWhole = (value: unknown) => boolean;
const inUnitFile: IsWhole = () => true;
const inDropIn: IsWhole = (value) => !Array.isArray(value);

function sectionLines(
  section: Section,
  keys: object,
  isWhole: IsWhole,
): string[] {
  const kinds = new Map<string, Kind>(Object.entries(SECTIONS[section]));
  const losses = new Map<string, Loss<unknown>>(
    Object.entries(KEY_LOSSES[section] ?? {}),
  );
  const given: [string, unknown][] = Object.entries(keys);
  const sorted = given.toSorted(byName);
  const check: SectionCheck | undefined = SECTION_CHECKS[section];
  check?.refuse(
    Object.fromEntries(
      given.flatMap(([key, value]) => {
        if (isReset(value)) return [[key, value.then]];
        return isWhole(value) ? [[key, value]] : [];
      }),
    ),
  );
  // After `withResetsFirst()` a family has the name of a directive, which the caller did not write.
  for (const [key] of sorted)
    if (!kinds.has(DIRECTIVES.get(key) ?? key)) throw noKey(section, key);
  return withResetsFirst(sorted).flatMap(([key, value]) => {
    const kind = kinds.get(key);
    // A family with no reset, or a line of `Listen` or `StandardInput`.
    if (kind === undefined) throw noKey(section, key);
    if (value === EMPTY) return line(key, value);
    try {
      if (UNESCAPED.has(key)) refuseUnescaping(value);
      const loss = losses.get(key);
      if (loss !== undefined) refuseLost(loss, value);
      return written(kind, value).map((text) => line(key, text));
    } catch (error) {
      // An encoder does not know its key. The value can be a secret, so no message has it.
      if (error instanceof RangeError)
        throw new RangeError(`${key} of [${section}]: ${error.message}`, {
          cause: error,
        });
      throw error;
    }
  });
}

function noKey(section: Section, key: string): RangeError {
  return new RangeError(`[${section}] has no key ${key}`);
}

/** systemd expands `%i` in Also= with the DefaultInstance= of a line before it. */
export function byName([a]: [string, unknown], [b]: [string, unknown]): number {
  return (
    Number(b === 'DefaultInstance') - Number(a === 'DefaultInstance') ||
    (a < b ? -1 : 1)
  );
}

/**
 * systemd keeps several keys in one list, such as each `Condition…=`, and an empty one of them empties it. So all resets come before the first value.
 */
export function withResetsFirst(
  values: readonly [string, unknown][],
): [string, unknown][] {
  return [
    ...values
      .filter(([, value]) => isReset(value))
      .map(([key]): [string, unknown] => [DIRECTIVES.get(key) ?? key, EMPTY]),
    ...values.flatMap(([key, value]) => {
      if (!isReset(value)) return directives(key, value);
      return value.then === undefined ? [] : directives(key, value.then);
    }),
  ];
}

/** The key that resets each family, with the directive whose empty value does it: see `Families` of drop-in-file.ts. */
export const FAMILY_RESETS = {
  Conditions: 'ConditionPathExists',
  Asserts: 'AssertPathExists',
  Timers: 'OnCalendar',
  Paths: 'PathExists',
  Listen: 'ListenStream',
  StandardInput: 'StandardInputData',
  BindMounts: 'BindPaths',
  LoadCredentials: 'LoadCredential',
  SetCredentials: 'SetCredential',
  IOSchedulingClassAndPriority: 'IOSchedulingClass',
  CPUSchedulingPolicyAndPriority: 'CPUSchedulingPolicy',
  RuntimeDirectoryAndMode: 'RuntimeDirectory',
  StateDirectoryAndMode: 'StateDirectory',
  CacheDirectoryAndMode: 'CacheDirectory',
  LogsDirectoryAndMode: 'LogsDirectory',
  ConfigurationDirectoryAndMode: 'ConfigurationDirectory',
} as const satisfies Families & { Listen: string; StandardInput: string };
const DIRECTIVES: ReadonlyMap<string, string> = new Map(
  Object.entries(FAMILY_RESETS),
);

/** No other value has a `reset` that is `true`: a variable of that name has a text. */
function isReset(
  value: unknown,
): value is { readonly reset: true; readonly then?: unknown } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'reset' in value &&
    value.reset === true
  );
}

/** A key is one directive, but for the two that hold lines of several, in their order. */
function directives(key: string, value: unknown): [string, unknown][] {
  if (key === 'Listen' && Array.isArray(value)) return inOrder(value);
  if (
    key === 'StandardInput' &&
    typeof value === 'object' &&
    value !== null &&
    'data' in value &&
    Array.isArray(value.data)
  )
    return [[key, 'data'], ...inOrder(value.data)];
  return [[key, value]];
}

/** `line()` refuses a newline that the text has itself. This is about one that systemd puts there. */
function refuseUnescaping(value: unknown): void {
  if (
    specifiedTexts(value).some((text) =>
      /%[IJPf]/.test(text.replaceAll('%%', '')),
    )
  )
    throw new RangeError(
      'the specifiers %I, %J, %P and %f unescape the name of the unit, which can hold a newline, and systemd reads the text after it as another setting of the service',
    );
}

function specifiedTexts(value: unknown): string[] {
  if (value instanceof Specified) return [value.text];
  return typeof value === 'object' && value !== null
    ? Object.values(value).flatMap(specifiedTexts)
    : [];
}

function inOrder(lines: readonly object[]): [string, unknown][] {
  return lines.flatMap((line) => Object.entries(line));
}

function written(kind: Kind, value: unknown): (string | typeof EMPTY)[] {
  const row: { readonly encoder: Encoder; readonly join?: Join } = KINDS[kind];
  // The types of the sections come from the same table, so the value is of this encoder.
  const encoder: AnyEncoder = { encode: ENCODERS[row.encoder] };
  const losses: readonly Loss<unknown>[] = KIND_LOSSES[kind] ?? [];
  if (row.join === undefined) {
    for (const loss of losses) refuseLost(loss, value);
    const texts = encoder.encode(value);
    return typeof texts === 'object' ? [...texts] : [texts];
  }
  if (!Array.isArray(value)) throw new RangeError('it takes a list');
  const members: unknown[] = value;
  for (const loss of losses)
    for (const member of members) refuseLost(loss, member);
  return JOINS[row.join](
    members
      .flatMap((member) => encoder.encode(member))
      .filter((text) => text !== EMPTY),
  );
}
/** Each function of ENCODERS, for a caller that has a kind and not its type. A method, because TypeScript compares the parameters of a function too strictly for that. */
export interface AnyEncoder {
  encode(value: unknown): Written;
}

function line(key: string, text: string | typeof EMPTY): string {
  if (text === EMPTY) return `${key}=`;
  if (text === '')
    throw new RangeError('systemd reads an empty value as not set');
  if (/^[ \t]|[ \t]$/.test(text))
    throw new RangeError('systemd cuts off a space or a tab at an end');
  // systemd ends a line at each of the three.
  if (/[\n\r]/.test(text) || text.includes('\0'))
    throw new RangeError(
      'a newline, a carriage return or a NUL would end the line',
    );
  if (/(?<!\\)(?:\\\\)*\\$/.test(text))
    throw new RangeError('a "\\" at the end joins the next line to this one');
  if (!text.isWellFormed())
    throw new RangeError(
      'Node.js writes another character for half of a surrogate pair',
    );
  return `${key}=${text}`;
}

/** What systemd does with a value without a message. */
export interface Loss<V> {
  /** For one member of a list. */
  happens(value: V): boolean;
  readonly because: string;
}

function refuseLost(loss: Loss<unknown>, value: unknown): void {
  if (loss.happens(value)) throw new RangeError(loss.because);
}

/** The texts and the numbers of a value, at any depth. */
function leaves(value: unknown): readonly unknown[] {
  if (value instanceof Specified) return [value.text];
  return typeof value === 'object' && value !== null
    ? Object.values(value).flatMap(leaves)
    : [value];
}

export function inText(sign: RegExp, because: string): Loss<unknown> {
  return {
    happens: (value) =>
      leaves(value).some((text) => typeof text === 'string' && sign.test(text)),
    because,
  };
}

/** A number is a count of bytes, so one with a fraction is a mistake. systemd reports a number below 1 for some of these keys, and one that is not finite for each. */
const FRACTIONAL_COUNT: Loss<unknown> = {
  happens: (value) =>
    leaves(value).some(
      (size) =>
        typeof size === 'number' &&
        Number.isFinite(size) &&
        !Number.isInteger(size),
    ),
  because: 'systemd cuts a size to whole bytes',
};
const FRACTION_OF_A_BYTE: Loss<unknown> = {
  happens: (value) =>
    FRACTIONAL_COUNT.happens(value) ||
    leaves(value).some(
      (size) =>
        typeof size === 'string' &&
        /[1-9]/.test(size) &&
        isBelowOneByte(size, 1024n),
    ),
  because: FRACTIONAL_COUNT.because,
};

/**
 * Whether systemd reads 0 for a size with a unit, such as `0.0001K` and `0K`. The other sizes, such as `2.3G`, lose less than one byte. `base` is what one `K` has.
 *
 * The spaces are those of `parse_size()` of systemd 259 and 263: at the start and before the unit. False for a text that it reports, and for one that is no size, such as a percentage or the path of a device.
 */
export function isBelowOneByte(text: string, base: 1000n | 1024n): boolean {
  const size = /^[ \t\n\v\f\r]*\+?(\d+)(?:\.(\d*))?[ \t\n\r]*([KMGTPE])$/.exec(
    text,
  );
  if (size === null) return false;
  const [, whole = '', fraction = '', unit = ''] = size;
  const parts =
    BigInt(whole + fraction) * base ** BigInt('KMGTPE'.indexOf(unit) + 1);
  return parts < 10n ** BigInt(fraction.length);
}
/** A number that has another value as octal. systemd reports a digit that is not octal, such as `08`, and `07` is 7 in both. */
const OCTAL = '0+[1-7][0-7]+';
function readsOctal(pattern: string): Loss<unknown> {
  return inText(
    new RegExp(pattern),
    'systemd reads a number with a leading 0 as octal',
  );
}
const OCTAL_RANGE = readsOctal(String.raw`(?<![\w.])${OCTAL}(?!\d)`);
/** systemd 259. 263 reports it. */
const OCTAL_PERCENT = readsOctal(String.raw`^\+?${OCTAL}(?:\.\d+)?%$`);
/** The same after a slice and a `:`, and before a `/` and the time. A check also takes a part of 1,000 and of 10,000. */
const OCTAL_PRESSURE = readsOctal(
  String.raw`(?:^|:)\s*\+?${OCTAL}(?:\.\d+)?[%‰‱]`,
);

/** By kind, what systemd loses or changes without a message, whatever key has the value. */
const KIND_LOSSES: { readonly [K in Kind]?: readonly Loss<KindValues[K]>[] } = {
  cgroup_socket_bind: [OCTAL_RANGE],
  condition_pressure: [OCTAL_PRESSURE],
  condition_size: [FRACTION_OF_A_BYTE],
  cpu_quota: [OCTAL_PERCENT],
  exec_cpu_affinity: [OCTAL_RANGE],
  exec_quota: [FRACTION_OF_A_BYTE, OCTAL_PERCENT],
  iec_size: [FRACTION_OF_A_BYTE],
  // systemd 263. 259 reports it.
  iec_size_long: [FRACTION_OF_A_BYTE],
  in_addr_prefixes: [readsOctal(`/${OCTAL}$`)],
  // In a unit file, systemd reports a size with a unit that is below one byte.
  io_limit: [FRACTIONAL_COUNT],
  limit_size: [FRACTION_OF_A_BYTE],
  listen_netlink: [readsOctal(String.raw`\s${OCTAL}$`)],
  // A port alone or after an address, or the number of a machine after `vsock:`. An IPv6 address has its own numbers in `[` and `]`.
  listen_socket: [
    readsOctal(
      String.raw`^(?:${OCTAL}$|(?:\[[^\]]*\]|[^@/[][^/]*):${OCTAL}(?!\d))`,
    ),
  ],
  managed_oom_mem_pressure_limit: [OCTAL_PERCENT],
  memory_limit: [FRACTION_OF_A_BYTE, OCTAL_PERCENT],
  numa_mask: [OCTAL_RANGE],
  socket_bindtodevice: [
    inText(/^\*$/, 'systemd reads "*" as no interface at all'),
  ],
  tasks_max: [OCTAL_PERCENT],
  unit_cpu_set: [OCTAL_RANGE],
};

/** The manuals say it of 0 for the timeouts of the other unit types, and not for these keys. In an assignment 0 is 0 until the next reload. */
const NO_TIMEOUT: Loss<TimeSpan> = {
  happens: (span) => microseconds(span) === 0n,
  because: 'systemd reads 0 as "infinity"',
};
const NO_QUEUE_SIZE: Loss<number | string> = {
  happens: (size) => Number.parseFloat(String(size)) <= 0,
  because:
    'with 0 or less, systemd uses neither size of the message queue, or cannot open it',
};
/** systemd applies only a number that is 0 or more: `socket_apply_socket_options()` in socket.c, read, not run. -1 is its "not set", and the only way back to it in a drop-in: systemd ignores the empty value of these keys. */
const NOT_APPLIED: Loss<number> = {
  happens: (value) => value < -1,
  because: 'systemd keeps a number below -1 and never applies it',
};

/** For an address such as `vsock-dgram:2:80` of `ListenStream`. The type of the value refuses it too, but for a `specified`. A word that is equal to the type of the key loses nothing. */
const DROPPED_TYPE =
  'systemd takes the type of the socket from the key, and drops the one in the address';

/** The same by section and key, for a value that is right for another key of its kind. */
const KEY_LOSSES: {
  readonly [S in Section]?: {
    readonly [K in keyof (typeof SECTIONS)[S]]?: Loss<
      KindValues[Extract<(typeof SECTIONS)[S][K], Kind>]
    >;
  };
} = {
  Service: {
    TimeoutSec: NO_TIMEOUT,
    TimeoutStartSec: NO_TIMEOUT,
    TimeoutStopSec: NO_TIMEOUT,
  },
  Socket: {
    IPTTL: NOT_APPLIED,
    ListenDatagram: inText(/^vsock-(?:stream|seqpacket):/, DROPPED_TYPE),
    ListenStream: inText(/^vsock-(?:dgram|seqpacket):/, DROPPED_TYPE),
    Mark: NOT_APPLIED,
    MessageQueueMaxMessages: NO_QUEUE_SIZE,
    MessageQueueMessageSize: NO_QUEUE_SIZE,
    Priority: NOT_APPLIED,
  },
  Unit: { JobRunningTimeoutSec: NO_TIMEOUT, JobTimeoutSec: NO_TIMEOUT },
};

/** What the keys of one section say together, or what needs the words of a message of its own. It names the key itself. */
interface SectionCheck {
  refuse(keys: object): void;
}
const SECTION_CHECKS: { readonly [S in Section]?: SectionCheck } = {
  Mount: {
    refuse(keys: NamespaceKeys & { readonly Options?: Text }) {
      refuseUnusedNamespace('Mount', keys);
      refuseFstabOption('Mount', keys.Options);
    },
  },
  Service: {
    refuse(keys: NamespaceKeys & RestartDelays) {
      refuseUnusedNamespace('Service', keys);
      refuseUnusedSteps(keys);
    },
  },
  Socket: {
    refuse(keys: NamespaceKeys & SocketUses) {
      refuseUnusedNamespace('Socket', keys);
      refuseUnusedByAddresses(keys);
    },
  },
  Swap: {
    refuse(keys: NamespaceKeys & { readonly Options?: Text }) {
      refuseUnusedNamespace('Swap', keys);
      refuseFstabOption('Swap', keys.Options);
      if (
        splitMountOptions(keys.Options).some((option) =>
          /^x-systemd\./.test(option),
        )
      )
        throw new RangeError(
          'Options of [Swap]: systemd ignores each option of a swap that begins with "x-systemd."',
        );
    },
  },
};

type NamespaceKeys = Pick<
  ExecKeys,
  'IPCNamespacePath' | 'NetworkNamespacePath' | 'PrivateIPC' | 'PrivateNetwork'
>;
/** systemd.exec(5) on each of the two paths: "If this option is used `PrivateNetwork=` has no effect." As a type, each pair doubles the members of the union of the process keys, and tsc then made 2.4 times as many types for this package. */
function refuseUnusedNamespace(
  section: Section,
  {
    IPCNamespacePath,
    NetworkNamespacePath,
    PrivateIPC,
    PrivateNetwork,
  }: NamespaceKeys,
): void {
  if (PrivateNetwork === true && NetworkNamespacePath !== undefined)
    throw new RangeError(
      `PrivateNetwork of [${section}]: systemd ignores it with NetworkNamespacePath`,
    );
  if (PrivateIPC === true && IPCNamespacePath !== undefined)
    throw new RangeError(
      `PrivateIPC of [${section}]: systemd ignores it with IPCNamespacePath`,
    );
}

type SocketUses = Pick<
  SocketKeys,
  | 'Listen'
  | 'MessageQueueMaxMessages'
  | 'MessageQueueMessageSize'
  | 'PipeSize'
  | 'SocketProtocol'
  | 'Writable'
>;
/** The keys that only one kind of address uses. A socket with no address at all is one that systemd refuses. */
function refuseUnusedByAddresses({
  Listen,
  MessageQueueMaxMessages,
  MessageQueueMessageSize,
  PipeSize,
  SocketProtocol,
  Writable,
}: SocketUses): void {
  if (Listen === undefined) return;
  const lines: readonly Partial<ListenLines>[] = Listen;
  const listensTo = (key: keyof ListenLines) =>
    lines.some((address) => address[key] !== undefined);
  if (Writable === true && !listensTo('ListenSpecial'))
    throw new RangeError(
      'Writable of [Socket]: systemd ignores it when Listen has no ListenSpecial',
    );
  // The type of a drop-in asks for no pair.
  if (
    (MessageQueueMaxMessages ?? MessageQueueMessageSize) !== undefined &&
    !listensTo('ListenMessageQueue')
  )
    throw new RangeError(
      'MessageQueueMaxMessages and MessageQueueMessageSize of [Socket]: systemd ignores them when Listen has no ListenMessageQueue',
    );
  if (PipeSize !== undefined && !listensTo('ListenFIFO'))
    throw new RangeError(
      'PipeSize of [Socket]: systemd ignores it when Listen has no ListenFIFO',
    );
  if (SocketProtocol === undefined) return;
  const key = SocketProtocol === 'udplite' ? 'ListenDatagram' : 'ListenStream';
  if (!lines.some(({ [key]: address }) => canBeInternet(address)))
    throw new RangeError(
      `SocketProtocol of [Socket]: systemd uses ${SocketProtocol} only for a ${key} with a port of the internet protocol. 263 ignores it for another one, and 259 cannot open the socket`,
    );
}

/** Not a path, a name in the abstract namespace or a `vsock:`. A `specified` can begin with a specifier, and nobody knows its text here. */
function canBeInternet(address: Path | SocketAddress | undefined): boolean {
  if (address === undefined) return false;
  const text = address instanceof Specified ? address.text : String(address);
  return !/^(?:[@/]|vsock)/.test(text);
}

type RestartDelays = Pick<ServiceKeys, 'RestartSec' | 'RestartMaxDelaySec'>;
/** systemd reports a `RestartSec` that is longer than `RestartMaxDelaySec`. */
function refuseUnusedSteps({
  RestartSec,
  RestartMaxDelaySec,
}: RestartDelays): void {
  if (RestartSec === undefined || RestartMaxDelaySec === undefined) return;
  const first = microseconds(RestartSec);
  if (first === 0n)
    throw new RangeError(
      'RestartSec of [Service]: systemd ignores RestartSteps and RestartMaxDelaySec when it is 0',
    );
  if (first !== undefined && first === microseconds(RestartMaxDelaySec))
    throw new RangeError(
      'RestartSec of [Service]: systemd ignores RestartSteps when it is equal to RestartMaxDelaySec',
    );
}

/**
 * The options that systemd acts on in /etc/fstab and in no unit, where it says nothing about them: systemd-fstab-generator(8) turns each into a unit or a key. From fstab-generator.c and generator.c of systemd 259 and 263. A unit has a key for most, such as `Wants` for `x-systemd.wants`.
 */
const FSTAB_OPTIONS = [
  'auto',
  'noauto',
  'comment=systemd.automount',
  'comment=systemd.device-timeout',
  'x-systemd.after',
  'x-systemd.automount',
  'x-systemd.before',
  'x-systemd.device-timeout',
  'x-systemd.growfs',
  'x-systemd.idle-timeout',
  'x-systemd.makefs',
  'x-systemd.mount-timeout',
  'x-systemd.onfailure',
  'x-systemd.pcrfs',
  'x-systemd.required-by',
  'x-systemd.requires',
  'x-systemd.requires-mounts-for',
  'x-systemd.rw-only',
  'x-systemd.validatefs',
  'x-systemd.wanted-by',
  'x-systemd.wants',
  'x-systemd.wants-mounts-for',
];

/** As `fstab_filter_options()` of systemd: a "\" before a comma makes it a part of the option. */
function splitMountOptions(options: Text | undefined): readonly string[] {
  if (options === undefined) return [];
  const text = options instanceof Specified ? options.text : options;
  return text.match(/(?:\\.|[^,])+/gs) ?? [];
}

/** For each of `FSTAB_OPTIONS`, alone or with a value. */
function refuseFstabOption(
  section: 'Mount' | 'Swap',
  options: Text | undefined,
): void {
  const given = splitMountOptions(options);
  const lost = FSTAB_OPTIONS.find((name) =>
    given.some((option) => option === name || option.startsWith(`${name}=`)),
  );
  if (lost !== undefined)
    throw new RangeError(
      `Options of [${section}]: ${lost} works only in /etc/fstab, and systemd ignores it in a unit`,
    );
}

/** What is between the texts of a list: see `Join`. */
export const JOINS: Readonly<
  Record<Join, (texts: readonly string[]) => string[]>
> = {
  lines: (texts) => [...texts],
  words: (texts) => [texts.map(quotedWord).join(' ')],
  'c-words': (texts) => [texts.map(cQuoted).join(' ')],
  'escaped-words': (texts) => [
    texts
      .map((text) => whole(text).replaceAll(/[\s\\]/g, String.raw`\$&`))
      .join(' '),
  ],
  'verbatim-words': (texts) => [texts.map(verbatimWord).join(' ')],
  'bare-words': (texts) => [texts.map(bareWord).join(' ')],
  tuples: (texts) => [texts.join(' ')],
  colons: (texts) => [
    texts.map((text) => escapedColons(whole(text))).join(':'),
  ],
};

/** The text of one value: see `Encoder`. */
export const ENCODERS: {
  readonly [E in Encoder]: (value: Encoded<E>) => Written;
} = {
  boolean: String,
  word: wordText,
  plain: String,
  octal: (mode) => mode.toString(8).padStart(4, '0'),
  span: spanText,
  'nanosecond-span': (span) => longEnough(spanWords(span), NANOSECOND),
  limit: (limit) =>
    typeof limit === 'object' ? `${limit.soft}:${limit.hard}` : String(limit),
  'limit-span': (limit) =>
    typeof limit === 'object' && 'soft' in limit
      ? `${spanText(limit.soft)}:${spanText(limit.hard)}`
      : spanText(limit),
  literal: (text) => text,
  text: expanded,
  'escaped-text': (text) => cEscaped(withoutNul(expanded(text))),
  base64: (bytes) => bytes.toBase64(),
  'working-directory': optionalPath,
  'environment-file': (value) =>
    // systemd reads this path with glob(3), also where no wildcard is meant.
    optionalPath(value).replaceAll(/[*?[\\]/g, String.raw`\$&`),
  'namespace-path': (value) => {
    if (typeof value === 'string' || value instanceof Specified)
      return expanded(value);
    return `${missingMark(value.ignoreMissing)}${value.inRoot === true ? '+' : ''}${expanded(value.path)}`;
  },
  command: commandLine,
  variables: (variables) =>
    quotedAssignments(
      variables,
      (name, value) => `${variableName(name)}=${expanded(value)}`,
    ),
  'log-fields': (fields) =>
    quotedAssignments(fields, (name, value) => {
      const text = expanded(value);
      // systemd hands the fields to the process that starts the service one on a line, with no escape.
      if (/[\n\r]/.test(text))
        throw new RangeError(
          'systemd reads the text after a newline or a carriage return as another setting of the service',
        );
      return `${variableName(name)}=${text}`;
    }),
  'exec-directory': (value) => {
    const { path, symlink, readOnly } = asExecDirectory(value);
    // systemd 259.
    refuseIn([path, symlink ?? ''], /"/, 'a "');
    return tuple(
      [
        path,
        ...(symlink === undefined && readOnly === undefined
          ? []
          : [symlink ?? '']),
      ],
      readOnly === true ? ['ro'] : [],
      cEscapedColons,
    );
  },
  'bind-path': (value) => {
    if (typeof value === 'string' || value instanceof Specified) {
      refuseIn([value], /"/, 'a "');
      return tuple([value], [], escapedColons);
    }
    refuseIn([value.source, value.destination], /"/, 'a "');
    return `${missingMark(value.ignoreMissing)}${tuple(
      [value.source, value.destination],
      value.recursive === false ? ['norbind'] : [],
      // systemd 259 knows no other escape here.
      escapedColons,
    )}`;
  },
  'temporary-file-system': (value) => {
    const { path, options } =
      typeof value === 'string' || value instanceof Specified
        ? { path: value, options: '' }
        : value;
    refuseIn([path], /[\\:]/, 'a "\\" or a ":"');
    if (options === '') refuseIn([path], /[ \t]$/, 'a space at its end');
    return options === '' ? expanded(path) : `${expanded(path)}:${options}`;
  },
  image: (value) => imageText(value, /["']/, 'a quote'),
  'extension-image': (value) => imageText(value, /["':]/, 'a quote or a ":"'),
  'partition-options': (partitions) => {
    const words = Object.entries(partitions).map(([partition, options]) =>
      verbatimWord(partitionOptions(partition, options)),
    );
    return words.length === 0 ? [] : words.join(' ');
  },
  credential: (value) => {
    if (typeof value === 'string') return credentialName(value);
    const path = expanded(value.path);
    if (/[ \\]/.test(path))
      throw new RangeError(
        'systemd cannot start the service with a space in the path of a credential, and finds a file with a "\\" only because it unescapes that path twice',
      );
    return `${credentialName(value.id)}:${path}`;
  },
  'credential-glob': (value) => {
    if (/[ \\]/.test(value))
      throw new RangeError(
        'systemd ends the name of a credential at a space, and drops a "\\"',
      );
    const colon = value.indexOf(':');
    // systemd expands no specifier in the new name.
    return colon === -1
      ? literal(value)
      : `${literal(value.slice(0, colon))}${value.slice(colon)}`;
  },
  'credential-values': (values) =>
    Object.entries(values).map(
      ([id, value]) => `${credentialName(id)}:${cEscaped(value)}`,
    ),
  'encrypted-credential-values': (values) =>
    Object.entries(values).map(
      ([id, bytes]) => `${credentialName(id)}:${bytes.toBase64()}`,
    ),
  'open-file': ({ path, name, mode, graceful }) => {
    const options = [
      ...(mode === undefined ? [] : [mode]),
      ...(graceful === true ? ['graceful'] : []),
    ].join(',');
    return [path, name ?? '', options]
      .map((part) =>
        cEscaped(withoutNul(part)).replaceAll(':', String.raw`\x3a`),
      )
      .join(':')
      .replace(/:+$/, '');
  },
  input: (value) => {
    if (typeof value === 'string') return standardStream(value);
    if (value.file !== undefined) return `file:${expanded(value.file)}`;
    throw new RangeError('its data is a list of lines');
  },
  output: (value) => {
    if (typeof value === 'string') return standardStream(value);
    if (value.file !== undefined) return `file:${expanded(value.file)}`;
    if (value.append !== undefined) return `append:${expanded(value.append)}`;
    return `truncate:${expanded(value.truncate)}`;
  },
  'allow-or-deny': (value) => {
    if (typeof value === 'boolean') return String(value);
    if (value === 'none') return value;
    return allowOrDeny(value, 'deny' in value ? value.deny : value);
  },
  'capability-set': (value) => {
    if (value === 'none') return EMPTY;
    return allowOrDeny(value, 'deny' in value ? value.deny : value);
  },
  'system-call-filter': (value) =>
    allowOrDeny(
      value,
      'deny' in value
        ? value.deny.map((denied) =>
            typeof denied === 'string'
              ? denied
              : `${denied.call}:${denied.error}`,
          )
        : value,
    ),
  patterns: (value) =>
    'deny' in value
      ? value.deny.map((pattern) => `~${whole(pattern)}`)
      : value.map(notNegated),
  'comma-list': (value) =>
    value === 'any' ? value : value.map(bareWord).join(','),
  controllers: (value) => {
    if (typeof value === 'boolean') return wordText(value);
    return value.length === 0 ? EMPTY : value.join(' ');
  },
  ranges: (value) => (typeof value === 'string' ? value : value.join(' ')),
  'device-access': ({ device, access }) =>
    `${quotedWord(expanded(device))} ${access}`,
  'device-value': ({ device, value }) =>
    `${quotedWord(expanded(device))} ${value}`,
  'device-span': ({ device, value }) =>
    `${quotedWord(expanded(device))} ${spanText(value)}`,
  'socket-bind': (value) =>
    value === 'any'
      ? value
      : [value.family, value.protocol, value.ports]
          .filter((part) => part !== undefined)
          .join(':'),
  'nft-set': ({ source, family, table, set }) =>
    [source, family, table, set].join(':'),
  'bpf-program': ({ type, path }) => `${type}:${expanded(path)}`,
  attributes: (attributes) =>
    Object.entries(attributes).map(([name, value]) => {
      if (name.includes('='))
        throw new RangeError('the name of an attribute ends at the first "="');
      return `${expanded(name)}=${expanded(value)}`;
    }),
  hostname: (value) =>
    typeof value === 'object'
      ? `${value.mode}:${expanded(value.hostname)}`
      : wordText(value),
  condition: (condition) => {
    const { value, not, any } =
      typeof condition === 'object' && 'value' in condition
        ? condition
        : { value: condition };
    const text = whole(conditionText(value));
    const signs = `${any === true ? '|' : ''}${not === true ? '!' : ''}`;
    // systemd takes one "|", then one "!", and skips the spaces after each.
    const taken = { '': /^[|!\s]/, '|': /^[!\s]/ }[signs] ?? /^\s/;
    if (taken.test(text))
      throw new RangeError(
        'systemd reads a "|" or a "!" before a check as "any" or "not", and skips a space',
      );
    return `${signs}${text}`;
  },
  calendar: ({ text }) => text,
};

/** The text for a key that expands specifiers. */
function expanded(value: string | number | Specified): string {
  if (typeof value === 'number') return String(value);
  return typeof value === 'string' ? literal(value) : value.text;
}

function wordText(value: string | boolean): string {
  if (typeof value === 'string') return value;
  return value ? 'yes' : 'no';
}

export function spanText(span: TimeSpan): string {
  const text = spanWords(span);
  if (typeof span !== 'object') return longEnough(text, MICROSECOND);
  // systemd read the text already, and has more spellings than `steps()`.
  if (span.microseconds === 0n && /[1-9]/.test(text))
    throw readsZero('microsecond');
  return text;
}

/** A bare number is seconds for most keys, nanoseconds for TimerSlackNSec= and microseconds for LimitRTTIME=, so each gets its unit. */
function spanWords(span: NanosecondSpan): string {
  if (typeof span === 'string') return span;
  if (typeof span === 'number') return `${span}s`;
  return span.text.replaceAll(/\d+(?:\.\d+)?(?![\d.]|\s*\p{Letter})/gu, '$&s');
}

function longEnough(text: string, step: bigint): string {
  if (/[1-9]/.test(text) && steps(text, step) === 0n)
    throw readsZero(step === NANOSECOND ? 'nanosecond' : 'microsecond');
  return text;
}

function readsZero(least: 'microsecond' | 'nanosecond'): RangeError {
  return new RangeError(
    `systemd counts no time below 1 ${least}, and reads this one as 0`,
  );
}

/** `USEC_INFINITY` of systemd. */
const INFINITY = 2n ** 64n - 1n;
/** The units of systemd.time(7), in nanoseconds. */
const UNITS: ReadonlyMap<string, bigint> = new Map([
  ['ns', 1n],
  ['us', 1000n],
  ['ms', 1_000_000n],
  ['s', 1_000_000_000n],
  ['min', 60_000_000_000n],
  ['h', 3_600_000_000_000n],
  ['d', 86_400_000_000_000n],
  ['w', 604_800_000_000_000n],
  ['month', 2_629_800_000_000_000n],
  ['y', 31_557_600_000_000_000n],
]);
const NANOSECOND = 1n;
const MICROSECOND = 1000n;

function microseconds(span: TimeSpan): bigint | undefined {
  if (span === 'infinity') return INFINITY;
  return typeof span === 'object'
    ? span.microseconds
    : steps(spanWords(span), MICROSECOND);
}

/** The steps of `step` nanoseconds in a number with one unit, as `parse_time()` and `parse_nsec()` of systemd count them, or undefined for a number that systemd does not take. */
function steps(text: string, step: bigint): bigint | undefined {
  const [, whole = '', fraction = '', name = ''] =
    /^(?:\+?(\d+))?(?:\.(\d+))?([a-z]+)$/.exec(text) ?? [];
  const nanoseconds = UNITS.get(name);
  if (nanoseconds === undefined) return undefined;
  const unit = nanoseconds / step;
  // systemd drops the rest of each digit after the point, so 0.0000015s is 1us.
  return Array.from(fraction).reduce(
    (sum, digit, index) =>
      sum + BigInt(digit) * (unit / 10n ** BigInt(index + 1)),
    BigInt(whole) * unit,
  );
}

function conditionText(
  value: boolean | string | Specified | Compared<string | number>,
): string {
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'object' && 'is' in value)
    return `${value.is} ${expanded(value.than)}`;
  return expanded(value);
}

function optionalPath(
  value: string | Specified | { readonly path: string | Specified },
): string {
  return typeof value === 'object' && 'path' in value
    ? `-${expanded(value.path)}`
    : expanded(value);
}

/** The `-` before a path that can be missing. */
function missingMark(ignoreMissing: true | undefined): '-' | '' {
  return ignoreMissing === true ? '-' : '';
}

/** `path:path:option`. Each part is a word of its own in its quotes, because systemd 259 looks for a `:` only outside of them. */
function tuple(
  paths: readonly (string | Specified)[],
  options: readonly string[],
  escape: (text: string) => string,
): string {
  return [
    ...paths.map((path) => verbatimWord(escape(expanded(path)))),
    ...options,
  ].join(':');
}

function allowOrDeny(value: object, names: readonly string[]): string {
  const words = names.map(bareWord);
  return 'deny' in value
    ? `~${words.join(' ')}`
    : words.map(notNegated).join(' ');
}

function notNegated(text: string): string {
  if (text.startsWith('~'))
    throw new RangeError(
      'systemd reads a "~" before a list as "all but these"',
    );
  return whole(text);
}

function credentialName(name: string): string {
  if (/[ :\\]/.test(name))
    throw new RangeError(
      'systemd cannot start the service with a space in the name of a credential, drops a "\\", and ends the name at a ":"',
    );
  return literal(name);
}

function variableName(name: string): string {
  if (name.includes('='))
    throw new RangeError(
      'systemd ends a name at the first "=", and takes the rest as a part of the value',
    );
  return literal(name);
}

/** One line with a word for each entry, or no line. */
function quotedAssignments(
  record: Readonly<Record<string, string | Specified>>,
  assignment: (name: string, value: string | Specified) => string,
): Written {
  const words = Object.entries(record).map(([name, value]) =>
    cQuoted(assignment(name, value)),
  );
  return words.length === 0 ? [] : words.join(' ');
}

/** `fd:name`, or a word of systemd. */
function standardStream(value: string): string {
  return value.startsWith('fd:') ? literal(value) : value;
}

function imageText(value: Path | Image, lost: RegExp, named: string): string {
  const image: Image =
    typeof value === 'string' || value instanceof Specified
      ? { source: value }
      : value;
  const { source, destination, ignoreMissing, options } = image;
  const paths = destination === undefined ? [source] : [source, destination];
  refuseIn(paths, lost, named);
  const partitions =
    options === undefined
      ? []
      : Object.entries(options).map(([partition, text]) =>
          imagePartitionOptions(partition, text),
        );
  if (partitions.length === 0)
    refuseIn(paths.slice(-1), / $/, 'a space at its end');
  return `${missingMark(ignoreMissing)}${tuple(
    paths,
    partitions,
    cEscapedColons,
  )}`;
}

/** The partitions of an image stand in one text with a `:` between them, and those of the root image are words of their own. */
function imagePartitionOptions(partition: string, options: string): string {
  if (/["']/.test(options))
    throw new RangeError(
      'systemd drops a pair of quotes in the mount options of an image',
    );
  if (options.includes(':'))
    throw new RangeError(
      'systemd reads the text after a ":" in the mount options of an image as the next partition',
    );
  return partitionOptions(partition, options);
}

function partitionOptions(partition: string, options: string): string {
  const text = `${partition}:${options}`;
  // systemd hands the options over in a text of words, and reads no escape in it. So a `\:` is no way to write a `:` either.
  if (/[ \\[\p{Cc}&&\p{ASCII}]]/v.test(text))
    throw new RangeError(
      'systemd changes or loses mount options with a space, a "\\" or a control character',
    );
  return literal(text.split(':').map(whole).join(':'));
}

/** systemd hands these paths to the process that starts the service in a text that this process does not read back as it was. */
function refuseIn(
  paths: readonly (string | Specified)[],
  lost: RegExp,
  named: string,
): void {
  if (paths.some((path) => lost.test(expanded(path))))
    throw new RangeError(
      `systemd takes a path with ${named} here, and then cannot start the service, or gives it another path`,
    );
}

function commandLine(command: Command): string {
  if (!('command' in command || 'shell' in command))
    return programLine('', command, undefined);
  const failure = command.ignoreFailure === true ? '-' : '';
  const prefix = `${failure}${command.privileges === undefined ? '' : { full: '+', 'keep-user': '!' }[command.privileges]}`;
  if ('shell' in command) {
    const shell = `${prefix}${command.shell === 'login' ? '|@' : '|'}`;
    // The script is a word of its own: systemd expands no specifier in one that touches the `|`.
    return command.script === undefined
      ? shell
      : `${shell} ${argument(command.script)}`;
  }
  return programLine(prefix, command.command, command.argv0);
}

function programLine(
  prefix: string,
  [program, ...args]: readonly [Program, ...Word[]],
  argv0: Text | undefined,
): string {
  const path = programPath(program);
  // systemd reads variables in the name that the program sees, though not in the path.
  const name =
    argv0 ?? (/^\$|\$[{$]/.test(path) ? new Specified(path) : undefined);
  return [
    `${prefix}${name === undefined ? '' : '@'}${commandWord(path)}`,
    ...[...(name === undefined ? [] : [name]), ...args].map(argument),
  ].join(' ');
}

/** systemd reads no variable in the path of the program, so its `$` stays one. */
function programPath(program: Program): string {
  const search = typeof program === 'object' && 'search' in program;
  const path = expanded(search ? program.search : program);
  if (/^[-@:|+!;]/.test(path))
    throw new RangeError(
      'systemd reads one of "-@:|+!;" at the start of the program as a prefix of the command, or as its end',
    );
  return path;
}

/** systemd reads variables in each word after the program, so a literal `$` is two. */
function argument(word: Word): string {
  if (typeof word === 'object' && !(word instanceof Specified))
    return word.variable === undefined
      ? `$${commandVariable(word.variables)}`
      : `"\${${commandVariable(word.variable)}}"`;
  return commandWord(expanded(word).replaceAll('$', () => '$$'));
}

/** systemd gives a word with a noncharacter to the program, and then `systemctl show` gives nothing for the unit: "Failed to get properties: Invalid argument". For the path of the program, systemd 263 reports it. */
function commandWord(text: string): string {
  if (NONCHARACTER.test(text))
    throw new RangeError(
      'systemctl shows no property of a unit with a noncharacter of Unicode in a command',
    );
  return cQuoted(text);
}

function commandVariable(name: string): string {
  if (!/^[a-z_]\w*$/i.test(name))
    throw new RangeError(
      'the name of a variable has ASCII letters, digits and "_", and begins with no digit',
    );
  return name;
}

const C_ESCAPES: ReadonlyMap<string, string> = new Map([
  ['\\', '\\\\'],
  ['\n', String.raw`\n`],
  ['\r', String.raw`\r`],
  ['\t', String.raw`\t`],
]);

/** The text as systemd unescapes it, with no character that a line cannot hold. */
export function cEscaped(text: string): string {
  return text.replaceAll(
    /[\\\p{Noncharacter_Code_Point}[\p{Cc}&&\p{ASCII}]]|^ | $/gv,
    (character) =>
      C_ESCAPES.get(character) ??
      Array.from(
        Buffer.from(character),
        (byte) => `\\x${byte.toString(16).padStart(2, '0')}`,
      ).join(''),
  );
}

function cQuoted(text: string): string {
  return `"${cEscaped(withoutNul(text)).replaceAll('"', String.raw`\"`)}"`;
}

function cEscapedColons(text: string): string {
  return cEscaped(withoutNul(text)).replaceAll(':', String.raw`\:`);
}

function escapedColons(text: string): string {
  return text.replaceAll(/[\\:]/g, String.raw`\$&`);
}

function withoutNul(text: string): string {
  if (text.includes('\0'))
    throw new RangeError('no text of a unit file can have a NUL');
  return text;
}

function whole(text: string): string {
  if (text === '') throw new RangeError('systemd reads no empty value here');
  return text;
}

export function quotedWord(text: string): string {
  return /[\s"'\\]/.test(whole(text))
    ? `"${text.replaceAll(/["\\]/g, String.raw`\$&`)}"`
    : text;
}

/** A word with quotes around it and no escape in it: a `"` stands in quotes of the other kind. */
function verbatimWord(text: string): string {
  return /[\s"']|\\$/.test(text) ? `"${text.replaceAll('"', `"'"'"`)}"` : text;
}

function bareWord(text: string): string {
  if (!/^[^\s,"']+$/.test(text))
    throw new RangeError(
      'a name here has a character, and no space, no comma and no quote',
    );
  return text;
}
