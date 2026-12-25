// Writes src/directives.generated.ts: each key of a unit file with its type and its kind, and
// the words and names of systemd. The keys come from systemd's own parser table, manual and
// interface description at the tag TAG, each file pinned by its sha256; the words that only a
// program prints come from the systemd of the same release in the image of the tests. The keys
// that systemd hands over with no escape come from the sources of both systemds of the tests.
// `--check` writes nothing: it fails when the file differs from what those sources give, and
// when a newer stable systemd gives other keys.
import { hash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { format, resolveConfig } from 'prettier';

import { Command, ExitError } from '@zukhruf/process';

import {
  DEBIAN,
  type Machine,
  ROOT,
  UBUNTU,
  startMachine,
} from '../src/testing/machine.ts';
import { drift, rawItems } from './drift.ts';
import {
  BY_KEY,
  COMMENTS,
  ENCODERS,
  HARMLESS_ITEMS,
  IN_ORDER,
  JOINS,
  KEY_NOTES,
  KEY_TYPES,
  KINDS,
  type Kind,
  LEGACY_CONTROLLERS,
  RAW_ITEMS,
  SYSTEM_ONLY,
} from './kinds.ts';

const TAG = `v${DEBIAN.release}`;
/** The older systemd of the tests. */
const OLDER_TAG = `v${UBUNTU.release}`;
const REPOSITORY = 'https://github.com/systemd/systemd';
const FILE = join(import.meta.dirname, '../src/directives.generated.ts');
const VALUES = join(import.meta.dirname, '../src/values.ts');

const PARSERS = 'src/core/load-fragment-gperf.gperf.in';
const ENUMERATIONS = 'src/shared/varlink-io.systemd.Unit.c';
const STATES = 'src/basic/unit-def.c';
const PROPERTIES = 'man/org.freedesktop.systemd1.xml';
const SECCOMP = 'src/shared/seccomp-util.c';
const SIGNALS = 'src/basic/signal-util.c';
const EXECUTOR = 'src/core/execute-serialize.c';
const READERS = 'src/core/load-fragment.c';
const SECURE_BITS = 'src/shared/securebits-util.c';
const SYSLOG = 'src/basic/syslog-util.c';
const COREDUMP = 'src/shared/coredump-util.c';
const NAMESPACES = 'src/basic/namespace-util.c';
const EXEC_PAGE = 'man/systemd.exec.xml';

/** Each file that the directives script reads, with the sha256 that it has at TAG. */
const SOURCES: ReadonlyMap<string, string> = new Map([
  [PARSERS, 'd76d4274dd343e687362557dc0fb19345bad3110ca08c151ce287c2ff137b79f'],
  [
    ENUMERATIONS,
    'f1fb6be407204bf0a9855cd44fb74f73ef48cb19f40ab3179a00ca0c25067f8a',
  ],
  [STATES, '80b771d328b1296e91e47c1557ad579267976319f76b76dd332be3744fe0d1b1'],
  [
    PROPERTIES,
    '8bbb218bdf8e184f5cda637f3ad57233fda054eccc0d10647f04a1099917af09',
  ],
  [SECCOMP, '6c67565e276097b9e8b645e64e0800d646ff6b30cf269bb3fc0302c7b82ae0ec'],
  [SIGNALS, '4364988994e3e5922a097bba091ae8a4ae242ced9a78647ba6e308a72cdd2a4a'],
  [
    EXECUTOR,
    '61cac489ba68684d22f40d464a5faa3f367e2b48d8b1cc985ab588523d087169',
  ],
  [READERS, 'aeada568d35d030470db7cb5219b9249cd373f414eb17ba8a9b2854899995a93'],
  [
    SECURE_BITS,
    '37f73ca1a1bf567e24fd029b8a1dd75549cae97fd1066ea100761670e063822a',
  ],
  [SYSLOG, 'c31cc535ea10bfc7f7f09f20e6646341031130d35647a520176df07782ffc080'],
  [
    COREDUMP,
    'cde01c7e5a5c7b8e6f1f9e748596b097bd69424a35e79bc76c9ee766150f5d8b',
  ],
  [
    NAMESPACES,
    '79c3ac595f0b58093f6ef333e2e2007fcdcd473ec9dfa5f59d9a3ec42d7b76dc',
  ],
  [
    'man/systemd.unit.xml',
    'afa8bd33e029af7370565c907cadcbb55633628323c2843ab4e8a4ab703135e8',
  ],
  [
    'man/systemd.service.xml',
    '3348285f27d07469499cd28875e2897c903acfab5a2ad8e498573ddb9df93dd7',
  ],
  [
    'man/systemd.socket.xml',
    'f46e550f10b0745ab6f6faac48c0c5da62b7d3e8ce712892e06daa474325f2b1',
  ],
  [
    'man/systemd.mount.xml',
    'f64e7b75b1bab33c4515df12c5e9e3a47034c22f3a5e05e58f0162059b8163ba',
  ],
  [
    'man/systemd.automount.xml',
    'd5ee19e36e7b19b985a5b2fb5e19fd80d3c917d1b29171b4e3f321390cdeb953',
  ],
  [
    'man/systemd.swap.xml',
    '49263841fa55263b9e6dd5da0408ea3c55a27a728eb2b7d2aeca2ba30e812a39',
  ],
  [
    'man/systemd.path.xml',
    'f8242563da17f614706067b274bb9ec03ef24d44969b01ff15deb35894ba45f7',
  ],
  [
    'man/systemd.timer.xml',
    'c60ae50a90a2045354e1f34080939bb594e4b790f60385ee5c4c279070483147',
  ],
  [
    'man/systemd.slice.xml',
    '9d29a67d24ebc27ce0b6382317f6fd0715604fe097614456343c573757a892ab',
  ],
  [
    'man/systemd.scope.xml',
    '266529b134eaf133ed1df8efa8ce5e069fda76ec06818142b3a3e542d7b09d3c',
  ],
  [
    EXEC_PAGE,
    '20dceb3b27c05f54542802ac21ff9739fa289ea4d23bf0b809b809fc2565c428',
  ],
  [
    'man/systemd.kill.xml',
    '448322830dbbd02c64cca99941ba92705afe9648241fc917db7a8d6ae7910e72',
  ],
  [
    'man/systemd.resource-control.xml',
    'fb99d0f39faf5ac9822e51ef390caa9ef53b15227052442c0a483560bdfd2821',
  ],
]);
/** The same for OLDER_TAG. */
const OLDER_SOURCES: ReadonlyMap<string, string> = new Map([
  [
    EXECUTOR,
    'de623033db9e144e5b371123cf0be21145ed2a8a81a681fda0134e0a6d8490da',
  ],
  [
    SECURE_BITS,
    'a8e242c8945642373f1d55b52edeeb53c7dc162496bbc5f4305c14b6accc3c2e',
  ],
]);

/** The keys that one manual page documents for a section, and the interface that has them. */
interface Group {
  readonly name: string;
  /** The constant of the generated file that has the kinds of the keys. */
  readonly constant: string;
  readonly page: string;
  /** The section whose keys the parser table has. Each section of a shared group has the same. */
  readonly section: string;
  /** Whether a key that `parser` reads is in this group, and not in another one of the page. */
  readonly has: (parser: string, limits: Limits) => boolean;
}
/** The fields of a unit type that a function of the parser table asks for. It ignores its key in a unit type without the field, though the table gives the key to its section. */
const LIMITS = ['can_delegate', 'can_set_managed_oom'] as const;
type Limit = (typeof LIMITS)[number];
/** Each such function, with its field. */
type Limits = ReadonlyMap<string, string>;
const named = (name: string) => ({
  name,
  constant: `${name.slice(0, 1).toLowerCase()}${name.slice(1)}Kinds`,
});
const group = (name: string, page: string, section: string): Group => ({
  ...named(name),
  page,
  section,
  has: (parser, limits) => !limits.has(parser),
});
const limited = (
  name: string,
  page: string,
  section: string,
  limit: Limit,
): Group => ({
  ...named(name),
  page,
  section,
  has: (parser, limits) => limits.get(parser) === limit,
});
const EXEC = group('Exec', 'exec', 'Service');
const KILL = group('Kill', 'kill', 'Service');
const RESOURCE_CONTROL = group('ResourceControl', 'resource-control', 'Slice');
const DELEGATE = limited(
  'Delegate',
  'resource-control',
  'Service',
  'can_delegate',
);
const MANAGED_OOM = limited(
  'ManagedOOM',
  'resource-control',
  'Service',
  'can_set_managed_oom',
);

/** The sections of systemd.syntax(7), each with the groups that its keys are in. */
const SECTIONS: ReadonlyMap<string, readonly [Group, ...Group[]]> = new Map([
  ['Unit', [group('Unit', 'unit', 'Unit')]],
  ['Install', [group('Install', 'unit', 'Install')]],
  [
    'Service',
    [
      group('Service', 'service', 'Service'),
      EXEC,
      KILL,
      RESOURCE_CONTROL,
      MANAGED_OOM,
      DELEGATE,
    ],
  ],
  [
    'Socket',
    [group('Socket', 'socket', 'Socket'), EXEC, KILL, RESOURCE_CONTROL],
  ],
  ['Mount', [group('Mount', 'mount', 'Mount'), EXEC, KILL, RESOURCE_CONTROL]],
  ['Automount', [group('Automount', 'automount', 'Automount')]],
  ['Swap', [group('Swap', 'swap', 'Swap'), EXEC, KILL, RESOURCE_CONTROL]],
  ['Path', [group('Path', 'path', 'Path')]],
  ['Timer', [group('Timer', 'timer', 'Timer')]],
  ['Slice', [group('Slice', 'slice', 'Slice'), RESOURCE_CONTROL, MANAGED_OOM]],
  [
    'Scope',
    [
      group('Scope', 'scope', 'Scope'),
      KILL,
      RESOURCE_CONTROL,
      MANAGED_OOM,
      DELEGATE,
    ],
  ],
]);
const GROUPS = new Set([...SECTIONS.values()].flat());

/** The unit types that systemd-run(1) makes. */
const TRANSIENT = ['service', 'scope', 'socket', 'timer', 'path'];

type Sources = ReadonlyMap<string, string>;

async function download(
  ref: string,
  paths: Iterable<string>,
): Promise<Sources> {
  return new Map(
    await Promise.all(
      [...paths].map(async (path) => {
        const url = `https://raw.githubusercontent.com/systemd/systemd/${ref}/${path}`;
        const response = await fetch(url, {
          signal: AbortSignal.timeout(60_000),
        });
        if (!response.ok)
          throw new Error(`${url}: HTTP ${String(response.status)}`);
        return [path, await response.text()] as const;
      }),
    ),
  );
}

/** The files of `pins` at a tag, each with the sha256 that `pins` has for it. */
async function pinned(
  ref: string,
  pins: ReadonlyMap<string, string>,
): Promise<Sources> {
  const sources = await download(ref, pins.keys());
  for (const [path, text] of sources) {
    const sha256 = hash('sha256', text);
    if (sha256 !== held(pins, path))
      throw new Error(
        `${path} at ${ref}: sha256 ${sha256}, pinned ${held(pins, path)}`,
      );
  }
  return sources;
}

function held<K, V>(entries: ReadonlyMap<K, V>, key: K): V {
  const value = entries.get(key);
  if (value === undefined) throw new Error(`Nothing for ${String(key)}`);
  return value;
}

function matches(text: string, pattern: RegExp): string[] {
  return Array.from(text.matchAll(pattern), ([whole, first]) => first ?? whole);
}

/** The two groups of each match of `pattern`. */
function pairs(text: string, pattern: RegExp): [string, string][] {
  return Array.from(text.matchAll(pattern), ([whole, first, second]) => {
    if (first === undefined || second === undefined)
      throw new Error(`${whole} has not both parts of ${String(pattern)}`);
    return [first, second];
  });
}

/** The parser function of each key of the parser table, by section. It throws for a line that names a parser and that it cannot read. */
export function parsers(table: string): Map<string, Map<string, string>> {
  const macros = new Map<string, Map<string, string>>();
  const sections = new Map<string, Map<string, string>>();
  // A key has a second line for a systemd that is built without its library, which only warns.
  const put = (keys: Map<string, string>, key: string, parser: string) => {
    if (!keys.has(key) || parser !== 'warn_compat') keys.set(key, parser);
  };
  const add = (section: string, key: string, parser: string) => {
    const keys = sections.get(section) ?? new Map<string, string>();
    sections.set(section, keys);
    put(keys, key, parser);
  };
  let macro: Map<string, string> | undefined;
  for (const line of table.split('\n')) {
    const opened = /macro\s+(\w+)\(type\)/.exec(line)?.[1];
    const [, used, section] =
      /^\{\{\s*(\w+)\('(\w+)'\)\s*\}\}/.exec(line) ?? [];
    const [, owner, key, parser] =
      /^(\{\{type\}\}|\w+)\.(\w+),\s*(?:config_parse_)?(\w+),/.exec(line) ?? [];
    if (opened !== undefined) {
      macro = new Map();
      macros.set(opened, macro);
    } else if (line.includes('endmacro')) macro = undefined;
    else if (used !== undefined && section !== undefined)
      for (const [name, read] of held(macros, used)) add(section, name, read);
    else if (owner !== undefined && key !== undefined && parser !== undefined) {
      if (macro === undefined) add(owner, key, parser);
      else put(macro, key, parser);
    } else if (line.includes('config_parse'))
      throw new Error(`${PARSERS} has a line that I cannot read: ${line}`);
  }
  return sections;
}

interface Documented {
  readonly since: string | undefined;
  readonly systemOnly: boolean;
  /** The page says that a user manager needs a user namespace for the key. */
  readonly namespaced: boolean;
}

/** What a manual page says about each key. An entry inside another one has its own facts. */
function documented(page: string): Map<string, Documented> {
  const keys = new Map<string, Documented>();
  const open: string[] = [];
  let end = 0;
  for (const tag of page.matchAll(
    /<varlistentry\b[^>]*>|<\/varlistentry>|$/g,
  )) {
    const own = open.pop();
    const text = (own ?? '') + page.slice(end, tag.index);
    end = tag.index + tag[0].length;
    if (tag[0].startsWith('</')) {
      const facts = {
        // A word of the key can have a version of its own: the entry ends with the key's.
        since: matches(
          text,
          /xpointer="v(\d+)"\/>\s*(?:<\/para>\s*)?<\/listitem>\s*$/g,
        ).at(0),
        systemOnly:
          text.includes('href="system-only.xml"') ||
          /only available (?:in|for|to) system services|not (?:in|for) per-user services/.test(
            text.replaceAll(/<[^>]+>/g, '').replaceAll(/\s+/g, ' '),
          ),
        namespaced: text.includes('href="system-or-user-ns'),
      };
      for (const term of matches(text, /<term>([\s\S]*?)<\/term>/g))
        for (const key of matches(term, /<varname>([A-Z][A-Za-z0-9]+)=/g))
          if (!keys.has(key)) keys.set(key, facts);
    } else {
      if (own !== undefined) open.push(text);
      if (tag[0] !== '') open.push('');
    }
  }
  return keys;
}

const union = (words: readonly string[]) =>
  words.map((word) => `'${word}'`).join(' | ');

/** The type of an enumeration, where `yes` and `no` are `true` and `false`. */
function wordType(words: readonly string[]): string {
  const booleans = [
    ...(words.includes('yes') ? ['true'] : []),
    ...(words.includes('no') ? ['false'] : []),
  ];
  const others = words.filter((word) => word !== 'yes' && word !== 'no');
  return [booleans.length === 2 ? 'boolean' : booleans.join(''), union(others)]
    .filter((part) => part !== '')
    .join(' | ');
}

function alias(
  name: string,
  type: string,
  comments: ReadonlyMap<string, string>,
): string {
  const comment = comments.get(name);
  return `${comment === undefined ? '' : `/** ${comment} */\n`}export type ${name} = ${type};`;
}

const capitalized = (word: string) =>
  word.slice(0, 1).toUpperCase() + word.slice(1);

/** The words of the C string table `name` of `file`. */
function stringTable(file: string, code: string, name: string): string[] {
  const body = new RegExp(
    String.raw`\b${name}_table\[[^\]]*\] = \{([\s\S]*?)\n\};`,
  ).exec(code)?.[1];
  if (body === undefined) throw new Error(`${file} has no table ${name}`);
  return matches(body, /=\s*"([^"]+)"/g);
}

/** The functions of the parser table that ask what a unit type can do. */
export function unitTypeFields(readers: string): Limits {
  const unknown = new Set(
    matches(readers, /unit_vtable\[t\]->(can_\w+)/g),
  ).difference(new Set<string>(LIMITS));
  if (unknown.size > 0)
    throw new Error(
      `${READERS} has a function that asks for ${[...unknown].join(', ')}. Add each to LIMITS of scripts/directives.ts, with a group for its keys`,
    );
  const limits = new Map(
    pairs(
      readers,
      /\nint config_parse_(\w+)\((?:(?!\n\}\n)[\s\S])*?unit_vtable\[t\]->(can_\w+)/g,
    ),
  );
  const asked = new Set(limits.values());
  for (const limit of LIMITS)
    if (!asked.has(limit))
      throw new Error(`${READERS} has no function that asks for ${limit}`);
  return limits;
}

/** The words of SecureBits= in the function that reads them. */
function secureBits(code: string): string[] {
  const reader = /\nint secure_bits_from_string\([\s\S]*?\n\}/.exec(code)?.[0];
  if (reader === undefined)
    throw new Error(`${SECURE_BITS} has no secure_bits_from_string()`);
  return matches(reader, /streq\(word, "([^"]+)"\)/g);
}

/** The words of systemd that no interface description has, each from the table or the function that reads them. */
export function sourceWords(
  sources: Sources,
): ReadonlyMap<string, readonly string[]> {
  const syslog = held(sources, SYSLOG);
  const coredump = held(sources, COREDUMP);
  // systemd takes a name of architecture.c when it is one of the processor that it was built for, so only the manual has the list.
  const personalities =
    /Takes one of the architecture identifiers\s([\s\S]*?)\.\s+Which/.exec(
      held(sources, EXEC_PAGE),
    )?.[1] ?? '';
  const parts = new Map([
    ['LogLevel', [stringTable(SYSLOG, syslog, 'log_level')]],
    ['LogFacility', [stringTable(SYSLOG, syslog, 'log_facility_unshifted')]],
    ['SecureBit', [secureBits(held(sources, SECURE_BITS))]],
    [
      'CoredumpMapping',
      [
        stringTable(COREDUMP, coredump, 'coredump_filter'),
        matches(coredump, /streq\(n, "([^"]+)"\)/g),
      ],
    ],
    ['Personality', [matches(personalities, /<constant>([^<]+)<\/constant>/g)]],
    [
      'NamespaceType',
      [
        matches(
          held(sources, NAMESPACES),
          /\[NAMESPACE_\w+\]\s*=\s*\{\s*"([^"]+)"/g,
        ),
      ],
    ],
  ]);
  return new Map(
    Array.from(parts, ([name, lists]) => {
      if (lists.some((list) => list.length === 0))
        throw new Error(`No words for ${name} in a part of its source`);
      return [name, lists.flat()];
    }),
  );
}

/** The keys whose text a systemd of the tests writes with no escape, and those of them where only the older one does. */
function unescaped(
  source: string,
  older: string,
): { readonly keys: string[]; readonly olderOnly: string[] } {
  const now = rawItems(source);
  const items = now.union(rawItems(older));
  const unknown = [...items].filter(
    (item) => !RAW_ITEMS.has(item) && !HARMLESS_ITEMS.has(item),
  );
  if (unknown.length > 0)
    throw new Error(
      `${EXECUTOR} writes ${unknown.join(', ')} with no escape. Add each to RAW_ITEMS or HARMLESS_ITEMS of scripts/kinds.ts`,
    );
  const gone = [...RAW_ITEMS.keys(), ...HARMLESS_ITEMS].filter(
    (item) => !items.has(item),
  );
  if (gone.length > 0)
    throw new Error(
      `No ${EXECUTOR} writes ${gone.join(', ')} with no escape. Remove each from RAW_ITEMS or HARMLESS_ITEMS of scripts/kinds.ts`,
    );
  const rawKeys = (written: ReadonlySet<string>) =>
    new Set(
      [...RAW_ITEMS].flatMap(([item, keys]) => (written.has(item) ? keys : [])),
    );
  const keys = rawKeys(items);
  return {
    keys: [...keys].toSorted(),
    olderOnly: [...keys.difference(rawKeys(now))].toSorted(),
  };
}

const NAMESPACED =
  ' In a user manager it needs a kernel that lets the manager make user namespaces. Where the sysctl `kernel.apparmor_restrict_unprivileged_userns` is 1, the default of Ubuntu, the key protects nothing, or the unit does not start.';

/** What the sources give: the interfaces of the keys, their kinds, the enumerations, the states and the names of the properties. `older` are the files of OLDER_TAG, and `values` is the text of src/values.ts, whose types the keys take. */
function tables(sources: Sources, older: Sources, values: string): string {
  const parsed = parsers(held(sources, PARSERS));
  const limits = unitTypeFields(held(sources, READERS));
  const pages = new Map(
    [...new Set([...GROUPS].map(({ page }) => page))].map((page) => [
      page,
      documented(held(sources, `man/systemd.${page}.xml`)),
    ]),
  );
  const kindName = (key: string, parser: string): string => {
    const byKey = BY_KEY.get(parser);
    const name = byKey === undefined ? parser : byKey.get(key);
    if (name === undefined || !KINDS.has(name))
      throw new Error(
        `scripts/kinds.ts has no row for ${key}=, which config_parse_${parser} reads`,
      );
    return name;
  };
  const used = new Map<string, Kind>();
  const typed = new Set<string>();
  const parts: string[] = [];

  for (const { name, constant, page, section, has } of GROUPS) {
    const facts = held(pages, page);
    const any: string[] = [];
    const system: string[] = [];
    const rows: string[] = [];
    const families = new Map<string, string[]>();
    let generic = false;
    for (const [key, parser] of held(parsed, section)) {
      const fact = facts.get(key);
      if (fact === undefined || !has(parser, limits)) continue;
      const kind = kindName(key, parser);
      const row = held(KINDS, kind);
      used.set(kind, row);
      typed.add(key);
      rows.push(`${key}: '${kind}',`);
      // One entry has all of the Assert keys: each is as old as its Condition key.
      const { since } = facts.get(key.replace(/^Assert/, 'Condition')) ?? fact;
      const systemOnly = fact.systemOnly || SYSTEM_ONLY.includes(key);
      const type = KEY_TYPES.get(key) ?? row.type;
      if (row.type.includes('<M>')) generic = true;
      const note = KEY_NOTES.get(kind);
      const comment = `/** systemd.${page}(5).${since === undefined ? '' : ` Since ${since}.`}${fact.namespaced ? NAMESPACED : ''}${note === undefined ? '' : ` ${note}`} */`;
      const holder = IN_ORDER.get(parser);
      if (holder !== undefined) {
        const lines = families.get(holder) ?? [];
        families.set(holder, lines);
        lines.push(comment, `${key}: ${type};`);
        continue;
      }
      (systemOnly ? system : any).push(
        comment,
        `${key}?: ${'join' in row ? `readonly [${type}, ...(${type})[]]` : type};`,
      );
    }
    // A holder that is no key of systemd: `Listen`. The type of `StandardInput` has its lines itself.
    const added = [...families.keys()].filter(
      (holder) => !held(parsed, section).has(holder),
    );
    any.unshift(
      ...added.flatMap((holder) => [
        `/** The \`${holder}\` lines of systemd.${page}(5), in their order. */`,
        `${holder}?: Lines<${holder}Lines>;`,
      ]),
    );
    for (const [holder, lines] of families)
      parts.push(
        `/** The lines of \`${holder}\` in \`${name}Keys\`. */\nexport interface ${holder}Lines {\n${lines.join('\n')}\n}`,
      );
    parts.push(
      `export interface ${name}Keys${generic ? '<M extends ManagerKind>' : ''} {\n${any.join('\n')}\n}`,
    );
    if (system.length > 0)
      parts.push(
        `/** The keys beside \`${name}Keys\` that work only in the system manager. */\nexport interface System${name}Keys {\n${system.join('\n')}\n}`,
      );
    const own = `keyof ${name}Keys${generic ? '<ManagerKind>' : ''}`;
    const keys = [
      added.length === 0 ? own : `Exclude<${own}, ${union(added)}>`,
      ...(system.length > 0 ? [`keyof System${name}Keys`] : []),
      ...families.keys().map((holder) => `keyof ${holder}Lines`),
    ].join(' | ');
    parts.push(
      `const ${constant} = {\n${rows.join('\n')}\n} as const satisfies Record<${keys}, Kind>;`,
    );
  }

  for (const [section, groups] of SECTIONS) {
    const keys = held(parsed, section);
    const grouped = new Set<string>();
    for (const { section: from, page, has } of groups)
      for (const [key, parser] of held(parsed, from)) {
        if (!held(pages, page).has(key) || !has(parser, limits)) continue;
        if (keys.get(key) !== parser)
          throw new Error(`[${section}] does not read ${key}= as [${from}]`);
        grouped.add(key);
      }
    const known = [...keys]
      .filter(
        ([key, parser]) =>
          !limits.has(parser) &&
          groups.some(({ page }) => held(pages, page).has(key)),
      )
      .map(([key]) => key);
    const missing = known.filter((key) => !grouped.has(key));
    if (missing.length > 0)
      throw new Error(`No group has ${missing.join(', ')} of [${section}]`);
  }
  parts.push(
    `/** The kind of each key, by the section that it is in. */\nexport const SECTIONS = {\n${[
      ...SECTIONS,
    ]
      .map(
        ([section, groups]) =>
          `${section}: { ${groups.map(({ constant }) => `...${constant}`).join(', ')} },`,
      )
      .join('\n')}\n} as const;`,
  );
  const raw = unescaped(held(sources, EXECUTOR), held(older, EXECUTOR));
  const untyped = [...raw.keys, ...KEY_TYPES.keys()].filter(
    (key) => !typed.has(key),
  );
  if (untyped.length > 0)
    throw new Error(
      `scripts/kinds.ts has ${untyped.join(', ')}, which no section has`,
    );
  parts.push(
    `/** The keys whose text systemd hands to the process that starts the service with no escape, so a newline in it begins another setting. ${raw.olderOnly.length === 0 ? `systemd ${UBUNTU.release} and ${DEBIAN.release} do it for each.` : `Only systemd ${UBUNTU.release} does it for ${raw.olderOnly.map((key) => `\`${key}\``).join(', ')}.`} */\nexport const UNESCAPED: ReadonlySet<string> = new Set([${raw.keys.map((key) => `'${key}'`).join(', ')}]);`,
  );

  const described = (texts: Readonly<Record<string, string>>) =>
    Object.entries(texts)
      .map(([name, text]) => `/** ${capitalized(text)}. */\n| '${name}'`)
      .join('\n');
  parts.push(
    `/** How one value is written. */\nexport type Encoder =\n${described(ENCODERS)};`,
    `/** What is between the values of a key that takes a list. */\nexport type Join =\n${described(JOINS)};`,
    `/** How a value of each kind is written. A kind is named after the function of systemd that reads it. One with no \`join\` takes one value. */\nexport const KINDS = {\n${[
      ...used,
    ]
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
      .map(
        ([name, row]) =>
          `${name}: { encoder: '${row.encoder}'${'join' in row ? `, join: '${row.join}'` : ''} },`,
      )
      .join(
        '\n',
      )}\n} as const satisfies Record<string, { readonly encoder: Encoder } | { readonly encoder: Encoder; readonly join: Join }>;`,
    'export type Kind = keyof typeof KINDS;',
    `/** The type of one value of each kind. A kind with a \`join\` takes a list of them. */
export interface KindValues {
${[...used]
  .toSorted(([a], [b]) => (a < b ? -1 : 1))
  .map(
    ([name, { type }]) => `${name}: ${type.replace('<M>', '<ManagerKind>')};`,
  )
  .join('\n')}
}`,
  );

  const enumerations = new Map(
    pairs(
      held(sources, ENUMERATIONS),
      /DEFINE_ENUM_TYPE\(\s*(\w+),([\s\S]*?)\);/g,
    ).map(([name, body]) => [
      name,
      matches(body, /ENUM_VALUE\((\w+)\)/g).map((word) =>
        word.replaceAll('_', '-'),
      ),
    ]),
  );
  const states = held(sources, STATES);
  const aliases = new Map<string, string>();
  for (const { type, encoder } of used.values())
    if (encoder === 'word' && /^\w+$/.test(type))
      aliases.set(type, wordType(held(enumerations, type)));
  aliases.set(
    'CGroupController',
    union(
      held(enumerations, 'CGroupController').filter(
        (name) => !LEGACY_CONTROLLERS.includes(name),
      ),
    ),
  );
  aliases.set('ServiceRestart', union(held(enumerations, 'ServiceRestart')));
  const words = sourceWords(sources);
  for (const [name, list] of words) aliases.set(name, union(list));
  const architectures = /\nint seccomp_arch_from_string\([\s\S]*?\n\}/.exec(
    held(sources, SECCOMP),
  )?.[0];
  if (architectures === undefined)
    throw new Error(`${SECCOMP} has no seccomp_arch_from_string()`);
  aliases.set(
    'SystemCallArchitecture',
    union(matches(architectures, /streq\(n, "([^"]+)"\)/g)),
  );
  aliases.set(
    'SignalName',
    union(
      stringTable(SIGNALS, held(sources, SIGNALS), 'static_signal').map(
        (name) => `SIG${name}`,
      ),
    ),
  );
  aliases.set(
    'LoadState',
    union(stringTable(STATES, states, 'unit_load_state')),
  );
  aliases.set(
    'ActiveState',
    union(stringTable(STATES, states, 'unit_active_state')),
  );
  for (const type of stringTable(STATES, states, 'unit_type')) {
    aliases.set(
      `${capitalized(type)}SubState`,
      union(stringTable(STATES, states, `${type}_state`)),
    );
    const results = enumerations.get(`${capitalized(type)}Result`);
    if (results !== undefined)
      aliases.set(`${capitalized(type)}Result`, union(results));
  }
  for (const [name, body] of pairs(
    held(sources, PROPERTIES),
    /<programlisting[^>]*interface="org\.freedesktop\.systemd1\.(\w+)"[^>]*>([\s\S]*?)<\/programlisting>/g,
  )) {
    const properties = matches(body, /read(?:only|write) \S+ (\w+) =/g);
    if (properties.length > 0 && name !== 'Job')
      aliases.set(`${name}Property`, union(properties));
    // `systemctl show` has no line for a relation with no property, such as `References`.
    if (name === 'Unit')
      aliases.set(
        'UnitRelation',
        union(
          stringTable(STATES, states, 'unit_dependency').filter((relation) =>
            properties.includes(relation),
          ),
        ),
      );
  }
  const newBits = [
    ...new Set(held(words, 'SecureBit')).difference(
      new Set(secureBits(held(older, SECURE_BITS))),
    ),
  ];
  const comments = new Map(COMMENTS);
  if (newBits.length > 0)
    comments.set(
      'SecureBit',
      `${held(COMMENTS, 'SecureBit')} systemd ${UBUNTU.release} does not have ${newBits.map((word) => `\`${word}\``).join(', ')}.`,
    );
  parts.push(
    ...[...aliases].map(([name, type]) => alias(name, type, comments)),
  );
  const typeNames = new Set([
    'ManagerKind',
    'Lines',
    ...[...used.values()].flatMap(({ type }) => matches(type, /\w+/g)),
  ]);
  const imported = matches(
    values,
    /^export (?:type|interface|class) (\w+)/gm,
  ).filter((name) => typeNames.has(name));
  return [
    `import type { ${imported.toSorted().join(', ')} } from './values.ts';`,
    ...parts,
  ].join('\n\n');
}

/** What the systemd of the release says itself: the words that no source file lists. */
async function programWords(machine: Machine): Promise<string> {
  const print = async (command: string): Promise<string> => {
    const run = await machine.exec({ Cmd: ['sh', '-c', command], ...ROOT });
    if (run.exitCode !== 0) throw new Error(`${command}: ${run.output}`);
    return run.stdout;
  };
  const analyze = (verb: string) => print(`systemd-analyze --no-pager ${verb}`);
  // The kernel of the machine that generates adds its own names below `# Unlisted`.
  const listed = async (verb: string) =>
    (await analyze(verb)).split('\n# Unlisted', 1).join('');
  const version = matches(
    await print('systemctl --version'),
    /^systemd (\d+)/g,
  );
  if (`v${version.join()}` !== TAG)
    throw new Error(`The image has systemd ${version.join()}, not ${TAG}`);

  // libc has names that systemd does not know, so systemd judges each.
  const errors = (
    await print("perl -MErrno -e 'print map { qq($_\\n) } sort keys %!'")
  )
    .trim()
    .split('\n');
  const service = '/tmp/errors.service';
  await machine.writeFiles([
    {
      path: service,
      data: `[Service]\nExecStart=/bin/true\n${errors.map((name) => `SystemCallErrorNumber=${name}\n`).join('')}`,
      mode: 0o644,
    },
  ]);
  const judged = await machine.exec({
    Cmd: ['systemd-analyze', '--man=no', 'verify', service],
    ...ROOT,
  });
  const refused = new Set(
    matches(
      judged.output,
      /Failed to parse SystemCallErrorNumber=(\w+), ignoring/g,
    ),
  );
  if (judged.exitCode !== 0 && refused.size === 0)
    throw new Error(`systemd-analyze verify: ${judged.output}`);

  const words = new Map<string, readonly string[]>([
    [
      'Capability',
      matches(await analyze('capability'), /^(cap_\w+)/gm).map((name) =>
        name.toUpperCase(),
      ),
    ],
    [
      'SystemCall',
      matches(await listed('syscall-filter'), /^\s*(@?[a-z_][\w-]*)$/gm),
    ],
    [
      'FileSystem',
      matches(
        await listed('filesystems'),
        /^\s*(@?[a-z0-9][\w.-]*)(?: \(magic: .*\))?$/gm,
      ),
    ],
    [
      'Architecture',
      [
        'native',
        ...matches(await analyze('architectures'), /^([a-z][\w-]*)\s/gm),
      ],
    ],
    [
      'ExitStatusName',
      matches(await analyze('exit-status'), /^([A-Z][A-Z0-9_]*)\s+\d+\s/gm),
    ],
    ['ErrorName', errors.filter((name) => !refused.has(name))],
  ]);
  for (const type of TRANSIENT)
    words.set(
      `Transient${capitalized(type)}Key`,
      matches(await analyze(`transient-settings ${type}`), /^(\w+)$/gm),
    );
  return [...words]
    .map(([name, list]) => {
      if (list.length === 0) throw new Error(`No words for ${name}`);
      return alias(name, union([...new Set(list)]), COMMENTS);
    })
    .join('\n\n');
}

async function render(keys: string, words: string): Promise<string> {
  const code = `// Generated by scripts/directives.ts from systemd ${TAG}; run
// \`npx nx run systemd:directives\` to write it again. Do not edit.
import type { AbsolutePath, UnitName, UnitType } from './names.ts';
${keys}

${words}
`;
  return format(code, { ...(await resolveConfig(FILE)), filepath: FILE });
}

/** The newest tag of a release: `v264` or `v263.1`, never `v264-rc1`. */
async function newestTag(): Promise<string> {
  const run = await new Command(
    'git',
    ['ls-remote', '--tags', '--refs', '--sort=version:refname', REPOSITORY],
    {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      clock: globalThis,
    },
  ).run({ signal: AbortSignal.timeout(60_000) });
  if (run.exitCode !== 0) throw new ExitError('git ls-remote', run);
  const newest = matches(run.stdout, /\trefs\/tags\/(v\d{3,}(?:\.\d+)?)$/gm).at(
    -1,
  );
  if (newest === undefined) throw new Error(`${REPOSITORY} has no release`);
  return newest;
}

// The tests import the parses.
if (import.meta.main) {
  const { values: options } = parseArgs({
    options: { check: { type: 'boolean' } },
  });
  const values = await readFile(VALUES, 'utf8');
  const older = await pinned(OLDER_TAG, OLDER_SOURCES);
  const keys = tables(await pinned(TAG, SOURCES), older, values);
  await using machine = await startMachine(
    DEBIAN,
    AbortSignal.timeout(600_000),
  );
  const generated = await render(keys, await programWords(machine));
  if (options.check === true) {
    const drifted = drift(await readFile(FILE, 'utf8'), generated);
    if (drifted !== undefined) {
      console.error(
        `${FILE} differs from what systemd ${TAG} gives: ${drifted}`,
      );
      process.exitCode = 1;
    }
    const newest = await newestTag();
    if (
      newest !== TAG &&
      tables(await download(newest, SOURCES.keys()), older, values) !== keys
    ) {
      console.error(
        `${REPOSITORY} has ${newest}, whose keys differ from those of ${TAG}`,
      );
      process.exitCode = 1;
    }
  } else await writeFile(FILE, generated);
}
