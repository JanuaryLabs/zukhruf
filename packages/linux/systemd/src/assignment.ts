import {
  type Encoder,
  type Join,
  KINDS,
  type Kind,
  type KindValues,
  type NamespaceType,
  SECTIONS,
} from './directives.generated.ts';
import {
  type AnyEncoder,
  EMPTY,
  ENCODERS,
  type Encoded,
  JOINS,
  type Loss,
  type Written,
  byName,
  cEscaped,
  inText,
  isBelowOneByte,
  quotedWord,
  render,
  spanText,
  withResetsFirst,
} from './render.ts';
import {
  type CalendarExpression,
  type Specified,
  type TimeSpanExpression,
  asExecDirectory,
} from './values.ts';

/** The type of a value for an assignment, where systemd expands no specifier. */
export type WithoutSpecifiers<T> = T extends Specified
  ? never
  : T extends Uint8Array | CalendarExpression | TimeSpanExpression
    ? T
    : { [K in keyof T]: WithoutSpecifiers<T[K]> };

/**
 * The keys of a section as `systemd-run --property=` and `systemctl set-property` read them, one `Key=value` for each argument, in the order of `render()`.
 *
 * Both hand the text to `bus_append_unit_property_assignment()` of systemd, which reads it by other rules than a unit file. Each text here gives the value that the same keys give in a unit file.
 *
 * systemd keeps the value in a file that it writes itself, and reads that file at each reload of the manager. A value that would be another one then is a RangeError: see `LOST_KINDS`.
 */
export function assignments(
  section: keyof typeof SECTIONS,
  keys: object,
): readonly string[] {
  // The file of systemd cannot hold what `render()` refuses either.
  render({ [section]: keys });
  const kinds = new Map<string, Kind>(Object.entries(SECTIONS[section]));
  const values: [string, unknown][] = Object.entries(keys);
  return withResetsFirst(values.toSorted(byName)).flatMap(([key, value]) => {
    const kind = kinds.get(key);
    if (kind === undefined)
      throw new Error(`render() took ${key}, which [${section}] does not have`);
    if (value === EMPTY) return `${key}=`;
    try {
      return assigned(kind, value).map(
        (text) => `${key}=${text === EMPTY ? '' : text}`,
      );
    } catch (error) {
      if (error instanceof RangeError)
        throw new RangeError(`${key} of [${section}]: ${error.message}`, {
          cause: error,
        });
      throw error;
    }
  });
}

type Assigned = string | typeof EMPTY;

function assigned(kind: Kind, value: unknown): readonly Assigned[] {
  const row: { readonly encoder: Encoder; readonly join?: Join } = KINDS[kind];
  const own = KIND_ENCODERS[kind] ?? OWN_ENCODERS[row.encoder];
  const encoder: AnyEncoder = { encode: own ?? ENCODERS[row.encoder] };
  const loss: Loss<unknown> | undefined = LOST_KINDS[kind];
  const texts = (member: unknown): Assigned[] => {
    const written = encoder.encode(member);
    if (loss?.happens(member) === true) throw lost(loss.because);
    const all: Assigned[] =
      typeof written === 'object' ? [...written] : [written];
    return own === undefined ? all.map((text) => undoubled(text)) : all;
  };
  if (row.join === undefined || !Array.isArray(value)) return texts(value);
  const members: unknown[] = value;
  return JOINS[ONE_IN_EACH.has(kind) ? 'lines' : ASSIGNED_JOINS[row.join]](
    members.flatMap(texts).filter((text) => text !== EMPTY),
  );
}

/** The text of a unit file with one `%` for each two. The value has no `Specified`, so `literal()` wrote each `%` of these encoders. */
function undoubled(text: Assigned): Assigned {
  return text === EMPTY ? text : text.replaceAll('%%', '%');
}

/** How an assignment reads what a unit file reads by each `Join`: a `\` before any character, and quotes of both kinds. */
const ASSIGNED_JOINS: Readonly<Record<Join, Join>> = {
  lines: 'lines',
  words: 'words',
  'c-words': 'c-words',
  'escaped-words': 'words',
  'verbatim-words': 'words',
  'bare-words': 'words',
  tuples: 'tuples',
  colons: 'words',
};

/** An assignment takes a word such as `localhost` only alone. */
const ONE_IN_EACH: ReadonlySet<Kind> = new Set(['in_addr_prefixes']);

/** The encoders that keep a `%` of their text as it is, and those whose text an assignment reads in another way. */
const OWN_ENCODERS: {
  readonly [E in Encoder]?: (value: WithoutSpecifiers<Encoded<E>>) => Written;
} = {
  'allow-or-deny': ENCODERS['allow-or-deny'],
  literal: ENCODERS.literal,
  patterns: ENCODERS.patterns,
  'credential-glob': (glob) => glob,
  'credential-values': (values) =>
    Object.entries(values).map(([id, value]) => `${id}:${cEscaped(value)}`),
  'log-fields': (fields) =>
    Object.entries(fields).map(([name, value]) => `${name}=${value}`),
  'temporary-file-system': (value) => {
    if (typeof value === 'string') return value;
    return value.options === '' ? value.path : `${value.path}:${value.options}`;
  },
  'exec-directory': (value) => {
    const { path, symlink, readOnly } = asExecDirectory(value);
    // systemd takes the word out of its quotes, and then does the same with each part of it.
    const parts = [
      path,
      ...(symlink === undefined && readOnly === undefined
        ? []
        : [symlink ?? '']),
    ].map((part) => part.replaceAll(/[\\:"']/g, String.raw`\$&`));
    return quotedWord(
      [...parts, ...(readOnly === true ? ['ro'] : [])].join(':'),
    );
  },
  'device-access': ({ device, access }) => `${device} ${access}`,
  'device-value': ({ device, value }) => `${spacelessDevice(device)} ${value}`,
  'device-span': ({ device, value }) =>
    `${spacelessDevice(device)} ${spanText(value)}`,
};

function spacelessDevice(device: string): string {
  if (device.includes(' '))
    throw new RangeError(
      'systemd ends the path of the device at the first space, and reads the rest as a part of the value',
    );
  return device;
}

/** The kinds that differ from the others of their encoder. */
const KIND_ENCODERS: {
  readonly [K in Kind]?: (value: WithoutSpecifiers<KindValues[K]>) => Written;
} = {
  service_refresh_on_reload: (value) => {
    if (typeof value === 'object') return ENCODERS['allow-or-deny'](value);
    return value ? 'extensions credentials' : EMPTY;
  },
  directories_configuration: (value) => {
    const { path, readOnly } = asExecDirectory(value);
    if (/[\\:"']/.test(path) || readOnly === true)
      throw new RangeError(
        'systemd 259 reads no ":" and no escape here, and takes each as a part of the path',
      );
    return quotedWord(path);
  },
  restrict_network_interfaces: (value) => {
    for (const name of 'deny' in value ? value.deny : value)
      checkInterface(name);
    return ENCODERS['allow-or-deny'](value);
  },
  io_limit: ({ device, value }) => {
    if (
      value === 0 ||
      (typeof value === 'string' && isBelowOneByte(value, 1000n))
    )
      throw new RangeError(
        'systemd takes a limit of 0, or one below one byte, only until the next reload of the manager, and reports it only in a unit file',
      );
    return `${spacelessDevice(device)} ${value}`;
  },
};

/** systemd drops a wrong name of an assignment without a message. In a unit file it reports one. */
function checkInterface(name: string): void {
  if (
    name.length > 127 ||
    !/^[\p{ASCII}--[\p{Cc} %:\/]]+$/v.test(name) ||
    /^(?:\d+|\.{1,2}|all|default)$/.test(name)
  )
    throw new RangeError(
      'the name of an interface has at most 127 printable ASCII characters, with no space, "%", "/" or ":", and is no number, ".", "..", "all" or "default"',
    );
}

function lost(because: string): RangeError {
  return new RangeError(
    `systemd keeps the value in a file that it writes itself, and has another value after a reload of the manager: ${because}`,
  );
}

const UNESCAPED_SIGN =
  'it writes a space, a quote and a "\\" as they are, and reads them as the end of a word or as an escape';
const UNESCAPED_PERCENT =
  'it writes a "%" as it is, and reads it as a specifier';
const DOUBLED_PERCENT = 'it writes "%%" for a "%", and reads both';
const ANY_PERCENT = inText(/%/, DOUBLED_PERCENT);
const ANY_BACKSLASH = inText(/\\/, UNESCAPED_SIGN);
/** What systemd reads as a specifier, or as a `%` for the two of `%%`. */
const SPECIFIER = String.raw`%[\da-z%]`;
const RAW_PERCENT = inText(new RegExp(SPECIFIER, 'i'), UNESCAPED_PERCENT);
/** The same for a text where systemd also reads `signs` in another way. */
function rawPercentOr(signs: string): Loss<unknown> {
  return inText(
    new RegExp(`${signs}|${SPECIFIER}`, 'i'),
    `${UNESCAPED_SIGN}, and ${UNESCAPED_PERCENT}`,
  );
}
const DEVICE_PATH = rawPercentOr(String.raw`["'\t\\]`);

const NAMESPACES = {
  cgroup: true,
  ipc: true,
  mnt: true,
  net: true,
  pid: true,
  time: true,
  user: true,
  uts: true,
} as const satisfies Record<NamespaceType, true>;

/** What `config_parse_exec()` of systemd takes for no program, though an assignment takes it: a path with one of these characters, the root folder, and an end in `/..`. 259 takes `*`, `?` and `[`. systemd drops each `/` and `/.` at the end of another path first. */
const NO_PROGRAM =
  /["'\\*?\[[\p{Cc}&&\p{ASCII}]]|^(?:\/\.?)+$|\/\.\.(?:\/\.?)*$/v;

/** By kind, what systemd 263 or 259 does not read back from its own file. */
const LOST_KINDS: {
  readonly [K in Kind]?: Loss<WithoutSpecifiers<KindValues[K]>>;
} = {
  bind_paths: inText(
    /[ \t':\\]/,
    `${UNESCAPED_SIGN}, and a ":" as the end of the path`,
  ),
  bpf_foreign_program: RAW_PERCENT,
  cgroup_nft_set: ANY_BACKSLASH,
  colon_separated_paths: inText(
    /\\|:$/,
    `${UNESCAPED_SIGN}. A ":" at the end is lost at once`,
  ),
  credential_text: inText(
    /^$| $/,
    'it reads no space at the end, and no empty credential',
  ),
  device_allow: DEVICE_PATH,
  directories_configuration: inText(
    /[\n\r]/,
    'systemd 259 writes a newline as it is',
  ),
  directories_linked: {
    happens: (value) => {
      const { path, symlink, readOnly } = asExecDirectory(value);
      return symlink === undefined
        ? readOnly === true || /[\n\r:\\]/.test(path)
        : /[ ']/.test(path + symlink);
    },
    because:
      'systemd 259 writes a newline, a ":" and a "\\" as they are, no quotes around a folder with a symlink, and a symlink "(null)" for a read-only folder that has none',
  },
  documentation: rawPercentOr(String.raw`[ \t"']|\\$`),
  exec: {
    happens: (command) => {
      if ('shell' in command)
        return (
          command.script !== undefined && /[$%]|^[-+:!@]/.test(command.script)
        );
      const { command: words, argv0 = '' } =
        'command' in command ? command : { command };
      const [program, ...args] = words;
      const path = typeof program === 'string' ? program : program.search;
      return (
        NO_PROGRAM.test(path) ||
        [path, argv0, ...args].some(
          (word) => typeof word !== 'string' || word.includes('$'),
        )
      );
    },
    because:
      'it takes no program with a path that has a quote, a "\\", a "*", a "?", a "[" or a control character, that is "/", or that ends in "/..". It writes "$$" for each "$", also for the one of a variable. In a script it also writes "%%" for a "%", and reads a "-", "+", ":", "!" or "@" at the start as a prefix of the command',
  },
  exec_quota: inText(
    /\.0*[1-9]\d*%$/,
    'it writes a percentage with no fraction, and rounds it up',
  ),
  exec_root_hash: ANY_PERCENT,
  exec_root_hash_sig: ANY_PERCENT,
  exec_selinux_context: inText(
    /^-/,
    'it reads a "-" at the start as "ignore a failure"',
  ),
  extension_images: always('systemd 259 writes no path'),
  import_credential: inText(/:.*%/, `in the new name ${DOUBLED_PERCENT}`),
  io_device_latency: DEVICE_PATH,
  io_device_weight: DEVICE_PATH,
  io_limit: DEVICE_PATH,
  ip_filter_bpf_progs: RAW_PERCENT,
  log_extra_fields: inText(/ /, UNESCAPED_SIGN),
  managed_oom_rules: inText(/ /, UNESCAPED_SIGN),
  mount_images: always('systemd 259 writes no path'),
  namespace_path_strv: inText(/["\\]/, UNESCAPED_SIGN),
  namespaces_delegated: {
    happens: (value) => value === false,
    because: 'it writes "none" as the empty value, which is "not set"',
  },
  namespaces_restricted: {
    happens: (value) =>
      value === true ||
      (typeof value === 'object' &&
        'deny' in value &&
        new Set<string>(value.deny).isSupersetOf(
          new Set(Object.keys(NAMESPACES)),
        )),
    because:
      'it writes "each namespace" as the empty value, which is "no restriction"',
  },
  open_file: {
    happens: ({ path, name, mode, graceful }) =>
      `${path}${name ?? ''}`.includes('%') ||
      name?.includes('\\') === true ||
      (mode === undefined && graceful !== true && (name ?? path).endsWith(' ')),
    because: `${DOUBLED_PERCENT}, writes a "\\" in the name as it is, and reads no space at the end`,
  },
  pid_file: RAW_PERCENT,
  restrict_filesystems: ANY_BACKSLASH,
  restrict_network_interfaces: ANY_BACKSLASH,
  root_image_options: always('systemd 259 writes no options'),
  string: ANY_PERCENT,
  temporary_filesystems: {
    happens: (value) => {
      const { path, options } =
        typeof value === 'string' ? { path: value, options: '' } : value;
      return /[ \t"']/.test(path + options) || /[%\\]/.test(options);
    },
    because: `${UNESCAPED_SIGN}. In the options ${DOUBLED_PERCENT}`,
  },
  unit_mounts_for: rawPercentOr(String.raw`[ \t"'\\]`),
  unit_path_strv_printf: inText(/[ \t"'\\]/, UNESCAPED_SIGN),
  user_group_strv_compat: inText(/[ \\]/, UNESCAPED_SIGN),
};

function always(because: string): Loss<unknown> {
  return { happens: () => true, because };
}
