import type Config from '@npmcli/config';
import type npmDefinitions from '@npmcli/config/lib/definitions/index.js';
import type typeDefs from '@npmcli/config/lib/type-defs.js';
import type nopt from 'nopt';

import { nth } from './nth.ts';

/**
 * npm's reader of its options: nopt over the types and shorthands of @npmcli/config's
 * definitions (@npmcli/config lib/index.js, loadCLI). The walk asks for it on the first
 * npm or npx it reads, and `loadNpm` imports those modules then: a line with neither
 * does not load them (ADR 0013).
 */
export interface NpmParser {
  readonly nopt: typeof nopt;
  readonly definitions: (typeof npmDefinitions)['definitions'];
  readonly nerfDarts: readonly string[];
  // A copy of the shorthands with no prototype, so that a word such as --constructor is
  // a key npm does not know.
  readonly shorthands: Readonly<Record<string, readonly string[]>>;
  readonly types: ReturnType<
    (typeof Config)['getTypesFromDefinitions']
  >['types'];
  readonly typeDefs: typeof typeDefs;
  // The options npx reads with no value (npm's bin/npx-cli.js, see npxArgv).
  readonly npxSwitches: ReadonlySet<string>;
}

/**
 * What the walk yields to the driver of `ShellLine.walk` for npm's parser: the driver
 * loads it with `loadNpm` and gives it back to the walk's `next`. It never reaches the
 * host.
 */
export const NPM_LOAD = { kind: 'npm-load' } as const;
export type NpmLoad = typeof NPM_LOAD;

const loaded: { parser?: Promise<NpmParser> } = {};

/**
 * npm's parser, loaded once in a process: the next walk that asks gets the same one. A
 * load that rejects is not kept, so a later walk tries the import again.
 */
export function loadNpm(): Promise<NpmParser> {
  loaded.parser ??= load().catch((error: unknown) => {
    delete loaded.parser;
    throw error;
  });
  return loaded.parser;
}

async function load(): Promise<NpmParser> {
  const [
    { default: Config },
    { default: npmDefinitions },
    { default: typeDefs },
    { default: nopt },
  ] = await Promise.all([
    import('@npmcli/config'),
    import('@npmcli/config/lib/definitions/index.js'),
    import('@npmcli/config/lib/type-defs.js'),
    import('nopt'),
  ]);
  const { definitions, nerfDarts } = npmDefinitions;
  const shorthands = { ...npmDefinitions.shorthands };
  Object.setPrototypeOf(shorthands, null);
  return {
    nopt,
    definitions,
    nerfDarts,
    shorthands,
    types: Config.getTypesFromDefinitions(definitions).types,
    typeDefs,
    npxSwitches: new Set([
      ...REMOVED_SWITCHES,
      ...Object.entries(definitions)
        .filter(
          ([, { type }]) =>
            type === Boolean || (Array.isArray(type) && type.includes(Boolean)),
        )
        .map(([key]) => key),
      'no-install',
      'quiet',
      'q',
      'version',
      'v',
      'help',
      'h',
    ]),
  };
}

// The keys @npmcli/config's checkUnknown takes besides its definitions (`internalEnv`).
const INTERNAL = new Set(['npm-version', 'global-prefix', 'local-prefix']);
// The words npm's deref (lib/utils/cmd-list.js) gives `exec`: the command, its alias and
// its one abbreviation that no other command shares.
const EXEC = new Set(['exec', 'exe', 'x']);

class Abbreviation extends Error {}

function parse(npm: NpmParser, args: readonly string[]) {
  return npm.nopt.lib.nopt([...args], {
    types: npm.types,
    shorthands: npm.shorthands,
    typeDefs: npm.typeDefs,
    invalidHandler: () => {},
    unknownHandler: () => {},
    abbrevHandler: (short) => {
      throw new Abbreviation(short);
    },
  });
}

// A key that @npmcli/config's checkUnknown collects from the command line: npm 12 refuses
// it with EUNKNOWNCONFIG, npm 11 warns and runs the command.
function unknownKey(npm: NpmParser, key: string): boolean {
  if (Object.hasOwn(npm.definitions, key) || INTERNAL.has(key)) return false;
  if (!key.includes(':')) return true;
  const base = key.slice(key.lastIndexOf(':') + 1);
  return !Object.hasOwn(npm.definitions, base) && !npm.nerfDarts.includes(base);
}

/**
 * The keys of npm 12's config (@npmcli/config 11.2.1's definitions) whose value is a
 * program or code that `npm exec` reaches besides its command, from the command line or
 * from an `npm_config_*` variable. `call` is the script of npm exec with no command, and
 * is read apart. Probed with npm 12.2.3:
 *
 * - `script-shell`: libnpmexec's run-script.js runs the command with it (`sh -c` by
 *   default); npx's `--shell` is this key (bin/npx-cli.js).
 * - `node-options`: @npmcli/config's set-envs.js exports it as NODE_OPTIONS to the
 *   command, whose `--require` runs a file in each node it starts.
 * - `editor`: set-envs.js exports it as EDITOR to the command.
 *
 * Not in the list: `shell` (only `npm explore`), `browser` and `viewer` (only npm's docs,
 * help and fund), `ignore-scripts` (npm exec still runs the command through the
 * script-shell), the install-only keys `node-gyp` (npm runs it to build a package with
 * native code that npx installs) and `git` (pacote runs it to fetch a package from a git
 * spec): an install already runs the package's own install scripts, which the walk does
 * not read, and neither changes the program npx runs or how it runs; and the config files
 * (`userconfig`, `globalconfig`, `prefix`), which the walk does not read (ADR 0006).
 */
export const PROGRAM_KEYS = ['script-shell', 'node-options', 'editor'] as const;

/**
 * The mark in front of a word whose value the walk does not know. No option of npm starts
 * with it, and a script that holds it is not known.
 */
export const UNKNOWN = '\0';

/**
 * What `npm exec` runs, in a folder the walk does not know (the workspace that holds the
 * folder npm starts in, or one that --workspace, --workspaces or a config names): a command,
 * given as the indices of the words npm passes it, the command first; a script for its
 * shell (`--call`); its shell, which reads its script from stdin (no command); after an
 * option whose effect the walk cannot tell, nothing it can name; or nothing at all, which
 * the first `reads` of the words say: up to npm's subcommand, or every word.
 */
export type NpmExec =
  | {
      readonly kind: 'command';
      readonly words: readonly number[];
      readonly nodeGyp: boolean;
    }
  | { readonly kind: 'call'; readonly script: string }
  | { readonly kind: 'stdin' }
  | { readonly kind: 'none'; readonly reads: number }
  | { readonly kind: 'unknown-option'; readonly option: string };

/**
 * What npm runs for the words after `npx`, or after `npm` (npm runs a command only through
 * `exec`). `none` when npm 11 and npm 12 both run nothing: another subcommand, --call with
 * a command (EUSAGE), --help, --usage, --version or --versions. Each word that starts with
 * {@link UNKNOWN} has a value the walk does not know.
 */
export function npmExec(
  npm: NpmParser,
  runs: 'npm' | 'npx',
  words: readonly string[],
): NpmExec {
  const { args, origins } =
    runs === 'npx'
      ? npxArgv(npm, words)
      : { args: [...words], origins: words.map((_, i) => i) };
  const unknown = (option: string) =>
    ({ kind: 'unknown-option', option }) as const;
  const none = { kind: 'none', reads: words.length } as const;
  // @npmcli/config's loadCLI: npm 12 refuses a shorthand of two or more letters after one
  // `-`, npm 11 warns and runs the command.
  const short = Object.keys(npm.shorthands).find(
    (key) => key.length > 1 && args.includes(`-${key}`),
  );
  if (short !== undefined) return unknown(`-${short}`);
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(npm, args);
  } catch (error) {
    // npm 12 refuses an abbreviated key, npm 11 expands it and runs the command.
    if (error instanceof Abbreviation) return unknown(`--${error.message}`);
    throw error;
  }
  const key = Object.keys(parsed).find(
    (name) => name !== 'argv' && unknownKey(npm, name),
  );
  if (key !== undefined) return unknown(`--${key}`);
  const [command, ...rest] = parsed.argv.remain;
  if (command === undefined) return none;
  // Only `npm` names another subcommand, so its words are the words given.
  if (!command.startsWith(UNKNOWN) && !EXEC.has(command))
    return {
      kind: 'none',
      reads:
        args.findIndex(
          (_, i) => parse(npm, args.slice(0, i + 1)).argv.remain.length > 0,
        ) + 1,
    };
  // Each word, as nopt reads it: positional, or an option or its value, before or after
  // the `--` that ends npm's options. nopt looks one word ahead, so a word's place is the
  // same in its prefix as in all the words; a word after the prefix's options end is
  // positional (`-y` is no value of an option nopt reads).
  const positional: number[] = [];
  let left = 0;
  for (let i = 0; i < args.length; i += 1) {
    const read = nth(args, i);
    const open =
      parse(npm, [...args.slice(0, i), '-y']).argv.remain.length === left;
    const remain = parse(npm, args.slice(0, i + 1)).argv.remain;
    if (remain.length > left) {
      // nopt split `--json=git`, or npx `-y=git`, and left `git`: a word the walk
      // does not hold.
      const origin = origins[i];
      if (
        remain.at(-1) !== read ||
        (origin !== null && origin !== undefined && words[origin] !== read)
      )
        return unknown((words[origin ?? -1] ?? read).replace(/=.*/s, ''));
      positional.push(i);
    }
    left = remain.length;
    // A value the walk does not know, which npm reads before its options end, as a word
    // or after `=`, other than the command and the script of --call: it may be `--` or an
    // option of npm, which nopt reads in its place.
    const value = read.startsWith(UNKNOWN)
      ? read
      : read.slice(read.indexOf(`=${UNKNOWN}`) + 1);
    if (
      value.startsWith(UNKNOWN) &&
      open &&
      positional.indexOf(i) !== 1 &&
      parsed['call'] !== value
    )
      return unknown(read.replace(UNKNOWN, ''));
  }
  if (['versions', 'version', 'usage'].some((name) => Boolean(parsed[name])))
    return none;
  const program = PROGRAM_KEYS.find((name) => parsed[name] !== undefined);
  if (program !== undefined) return unknown(`--${program}`);
  // node-gyp names what run-script's node-gyp shim runs (see walk.ts npmShimmed): npm
  // exports it to the command, whose node-gyp words the walk then reads under it, while a
  // script of --call or stdin may run node-gyp where the walk does not see the option.
  const nodeGyp = parsed['node-gyp'] !== undefined;
  const call = parsed['call'];
  if (typeof call === 'string' && call !== '') {
    // npm's exec.js: `if (call && args.length) throw this.usageError()`.
    // A script the walk does not know may start with `-`: nopt then reads it as an
    // option, and the command after it may run.
    if (rest.length > 0)
      return call.startsWith(UNKNOWN) ? unknown('--call') : none;
    return nodeGyp ? unknown('--node-gyp') : { kind: 'call', script: call };
  }
  if (rest.length === 0)
    return nodeGyp ? unknown('--node-gyp') : { kind: 'stdin' };
  return {
    kind: 'command',
    words: positional.slice(1).map((i) => {
      const origin = nth(origins, i);
      if (origin === null)
        throw new Error(
          `npm exec runs the word ${nth(args, i)}, which the line does not hold`,
        );
      return origin;
    }),
    nodeGyp,
  };
}

// npm's bin/npx-cli.js (npm 12.2.3): npx runs `npm exec` with its words after a pass of
// its own, which puts `--` before the first word no option takes. The pass is copied
// (docs/copied-from-npm.md) and keeps, for each word it gives npm, the index of the word
// of `words` it came from (null for `exec` and the `--` it adds).
const REMOVED_SWITCHES = new Set([
  'always-spawn',
  'ignore-existing',
  'shell-auto-fallback',
]);
const REMOVED_OPTS = new Set(['npm', 'node-arg', 'n']);
const REMOVED = REMOVED_SWITCHES.union(REMOVED_OPTS);
const NPX_OPTS = new Set([
  ...REMOVED_OPTS,
  'package',
  'p',
  'cache',
  'userconfig',
  'call',
  'c',
  'shell',
  'npm',
  'node-arg',
  'n',
]);

function npxArgv(
  npm: NpmParser,
  words: readonly string[],
): {
  readonly args: readonly string[];
  readonly origins: readonly (number | null)[];
} {
  const args = ['exec', ...words];
  const origins: (number | null)[] = [null, ...words.map((_, i) => i)];
  const replace = (at: number, count: number, ...added: string[]) => {
    origins.splice(at, count, ...added.map(() => origins[at] ?? null));
    args.splice(at, count, ...added);
  };
  for (let i = 1; i < args.length; i += 1) {
    const arg = nth(args, i);
    if (arg === '--') break;
    if (!arg.startsWith('-')) {
      args.splice(i, 0, '--');
      origins.splice(i, 0, null);
      break;
    }
    const [key = '', ...v] = arg.replace(/^-+/, '').split('=');
    const shorthand = npm.shorthands[key];
    if (key === 'p') args[i] = ['--package', ...v].join('=');
    else if (key === 'shell') args[i] = ['--script-shell', ...v].join('=');
    else if (key === 'no-install') args[i] = '--yes=false';
    else if (shorthand !== undefined && !REMOVED.has(key)) {
      replace(i, 1, ...shorthand, ...(v.length > 0 ? [v.join('=')] : []));
      i -= 1;
      continue;
    }
    if (REMOVED.has(key)) {
      replace(i, 1);
      i -= 1;
    }
    if (
      v.length === 0 &&
      !npm.npxSwitches.has(key) &&
      (NPX_OPTS.has(key) || !(args[i + 1]?.startsWith('-') ?? false))
    ) {
      if (REMOVED.has(key)) replace(i + 1, 1);
      else i += 1;
    }
  }
  return { args, origins };
}
