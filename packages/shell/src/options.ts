// The shell options that change what the walk knows, one value per shell variant (ADR
// 0011). Each option is on (true), off (false) or unknown (null), and where two paths meet
// an option they give two states is unknown, as every fact of the Scope (ADR 0008).
import type { Environment, EnvironmentValue } from './reached.ts';
import type { ShellVariant } from './shell-variant.ts';

export type OptionState = boolean | null;

// bash 5.3, and sh, which may be bash in POSIX mode or dash (the 'posix' variant): there
// each option is the join of the two shells' states, and dash, which has none of
// physical, cdable_vars and lastpipe, and is always in POSIX mode, leaves each at its
// default unless bash may turn it on. `allexport` (set -a) exports each variable written
// after it; `errexit` (set -e) ends the shell where a command fails, outside the places
// POSIX XCU 2.8.1 names (see Walker.ignoresErrexit); `physical` (set -P) makes cd go by
// the links on disk; `posix` (set -o posix) is bash's POSIX mode, which POSIXLY_CORRECT also turns on and off (variables.c
// sv_strict_posix); `cdableVars` (shopt cdable_vars) lets cd go where a variable says;
// `lastpipe` (shopt lastpipe) runs the last command of a pipe in this shell;
// `sourcepath` (shopt sourcepath, on as bash starts) makes `.` and `source` look a name
// without a `/` up in PATH, where off they read it from the folder; dash and bash in POSIX
// mode always look it up in PATH (probed: `shopt -u sourcepath; set -o posix; . x.sh`
// finds no x.sh of the folder); `nocasematch` (shopt nocasematch) makes the = == and !=
// of `[[ ]]` and the patterns of `case` match with case ignored, a quoted right side too
// (bash(1) shopt; probed: `shopt -s nocasematch; [[ A == "a" ]]` passes); `privileged`
// (set -p) makes a starting shell skip BASH_ENV and ENV and ignore BASHOPTS, and with -p
// SHELLOPTS too (see flagged).
export interface BashOptions {
  readonly variant: 'bash' | 'posix';
  readonly allexport: OptionState;
  readonly errexit: OptionState;
  readonly physical: OptionState;
  readonly posix: OptionState;
  readonly cdableVars: OptionState;
  readonly lastpipe: OptionState;
  readonly sourcepath: OptionState;
  readonly nocasematch: OptionState;
  readonly privileged: OptionState;
}

// zsh 5.9.1: all_export, err_exit, chase_links (cd goes by the links), chase_dots (a `..`
// goes by the links), cdable_vars, magic_equal_subst (a `~` after the `=` of a word shaped as an
// assignment expands), local_options (a function's return gives back the options it
// was called with, Src/exec.c doshfunc) and sh_option_letters (the letters of `set` and
// setopt are ksh's, where -T is traps_async and -w is no option; zshoptions(1) SINGLE
// LETTER OPTIONS), rcs, which a zsh starting up reads after /etc/zshenv: unset, it runs no
// other startup file (zsh(1) STARTUP/SHUTDOWN FILES; -f and --no-rcs unset it),
// posix_builtins, which sh and ksh emulation set, under which a `.` that reads no file ends
// the shell and keeps its own assignments, and path_dirs (-Q), under which `.` searches
// PATH for a name with a `/` too (probed: `emulate sh; . ./missing`, `setopt pathdirs`;
// no emulation sets path_dirs), and equals, on as zsh starts and off in any emulation but
// zsh's, under which a word that starts with an unquoted `=` is the path of the command it
// names (zshexpn(1) `=` expansion; probed: `print -r -- =ls` prints
// /run/current-system/sw/bin/ls, and `=ls` after `emulate sh`, `emulate csh` or `setopt
// no_equals`). sh_word_split splits an unquoted parameter's value on IFS, and glob_subst
// matches it as a pattern (zshoptions(1); both off as zsh starts, on in sh and ksh
// emulation, and glob_subst in csh's; probed: `P='a b'; setopt shwordsplit; printf
// '<%s>' $P` prints <a><b>). privileged (-p) makes a starting zsh skip its files in
// ZDOTDIR or HOME (probed: `zsh -p`).
export interface ZshOptions {
  readonly variant: 'zsh';
  readonly allexport: OptionState;
  readonly errexit: OptionState;
  readonly chaseLinks: OptionState;
  readonly chaseDots: OptionState;
  readonly cdableVars: OptionState;
  readonly magicEqualSubst: OptionState;
  readonly localOptions: OptionState;
  readonly shOptionLetters: OptionState;
  readonly rcs: OptionState;
  readonly posixBuiltins: OptionState;
  readonly pathDirs: OptionState;
  readonly equals: OptionState;
  readonly shWordSplit: OptionState;
  readonly globSubst: OptionState;
  readonly privileged: OptionState;
}

// mksh R59c: allexport (set -a), errexit (set -e) and physical (set -o physical). Not
// probed.
export interface MkshOptions {
  readonly variant: 'mksh';
  readonly allexport: OptionState;
  readonly errexit: OptionState;
  readonly physical: OptionState;
}

export type ShellOptions = BashOptions | ZshOptions | MkshOptions;

// The options of a command substitution: bash clears errexit in one outside POSIX mode
// (bash(1) `set -e`; inherit_errexit, which the walk does not hold, keeps it), and mksh,
// not probed, is taken to clear it, the state under which more paths run; zsh, dash and
// bash in POSIX mode keep it (probed: `set -e; x=$(cd /nope; pwd)` sets x in bash and
// ends zsh, dash and bash as sh).
export function substituted(options: ShellOptions): ShellOptions {
  if (options.variant === 'zsh' || options.errexit === false) return options;
  if (options.variant === 'mksh') return { ...options, errexit: false };
  if (options.posix === true) return options;
  return { ...options, errexit: options.posix === false ? false : null };
}

// Whether `options` are bash's, which sh (the 'posix' variant) holds too.
export const isBashOptions = (options: ShellOptions): options is BashOptions =>
  options.variant === 'bash' || options.variant === 'posix';

type BashField = Exclude<keyof BashOptions, 'variant'>;
type ZshField = Exclude<keyof ZshOptions, 'variant'>;
type MkshField = Exclude<keyof MkshOptions, 'variant'>;
type Field = BashField | ZshField | MkshField;

const BASH_FIELDS: readonly BashField[] = [
  'allexport',
  'errexit',
  'physical',
  'posix',
  'cdableVars',
  'lastpipe',
  'sourcepath',
  'nocasematch',
  'privileged',
];
const ZSH_FIELDS: readonly ZshField[] = [
  'allexport',
  'errexit',
  'chaseLinks',
  'chaseDots',
  'cdableVars',
  'magicEqualSubst',
  'localOptions',
  'shOptionLetters',
  'rcs',
  'posixBuiltins',
  'pathDirs',
  'equals',
  'shWordSplit',
  'globSubst',
  'privileged',
];
const MKSH_FIELDS: readonly MkshField[] = ['allexport', 'errexit', 'physical'];

const ALL_FIELDS: readonly Field[] = [
  ...BASH_FIELDS,
  ...ZSH_FIELDS,
  ...MKSH_FIELDS,
];

const isBashField = (field: Field): field is BashField =>
  BASH_FIELDS.some((each) => each === field);
const isZshField = (field: Field): field is ZshField =>
  ZSH_FIELDS.some((each) => each === field);
const isMkshField = (field: Field): field is MkshField =>
  MKSH_FIELDS.some((each) => each === field);

// The state of `field`, undefined where the variant holds no such option.
function stateOf(options: ShellOptions, field: Field): OptionState | undefined {
  if (options.variant === 'zsh')
    return isZshField(field) ? options[field] : undefined;
  if (options.variant === 'mksh')
    return isMkshField(field) ? options[field] : undefined;
  return isBashField(field) ? options[field] : undefined;
}

// The options with `field` set to `state`, where the variant holds it.
function write(
  options: ShellOptions,
  field: Field,
  state: OptionState,
): ShellOptions {
  if (options.variant === 'zsh')
    return isZshField(field) ? { ...options, [field]: state } : options;
  if (options.variant === 'mksh')
    return isMkshField(field) ? { ...options, [field]: state } : options;
  return isBashField(field) ? { ...options, [field]: state } : options;
}

// The value of `a`'s variant whose each option is what `state` gives for that option of
// `a` and of `b`; both come from one shell, so they share its variant.
function zip(
  a: ShellOptions,
  b: ShellOptions,
  state: (x: OptionState, y: OptionState) => OptionState,
): ShellOptions {
  let options = a;
  for (const field of ALL_FIELDS) {
    const x = stateOf(a, field);
    const y = stateOf(b, field);
    if (x !== undefined && y !== undefined)
      options = write(options, field, state(x, y));
  }
  return options;
}

export const sameOptions = (a: ShellOptions, b: ShellOptions): boolean =>
  a.variant === b.variant &&
  ALL_FIELDS.every((field) => stateOf(a, field) === stateOf(b, field));

export const joinOptions = (a: ShellOptions, b: ShellOptions): ShellOptions =>
  zip(a, b, (x, y) => (x === y ? x : null));

// Every option unknown: after a script the walk does not read, or a word it does not know
// that may name any option.
export const forgetOptions = (options: ShellOptions): ShellOptions =>
  zip(options, options, () => null);

// Each option as a shell starts with no option given: off, but zsh's rcs and equals and
// bash's sourcepath, which are on.
export const ZSH_DEFAULTS: ZshOptions = {
  variant: 'zsh',
  allexport: false,
  errexit: false,
  chaseLinks: false,
  chaseDots: false,
  cdableVars: false,
  magicEqualSubst: false,
  localOptions: false,
  shOptionLetters: false,
  rcs: true,
  posixBuiltins: false,
  pathDirs: false,
  equals: true,
  shWordSplit: false,
  globSubst: false,
  privileged: false,
};

function defaults(variant: ShellVariant): ShellOptions {
  if (variant === 'zsh') return ZSH_DEFAULTS;
  if (variant === 'mksh')
    return { variant, allexport: false, errexit: false, physical: false };
  return {
    variant,
    allexport: false,
    errexit: false,
    physical: false,
    posix: variant === 'posix',
    cdableVars: false,
    lastpipe: false,
    sourcepath: true,
    nocasematch: false,
    privileged: false,
  };
}

// The options of a shell as it starts in `environment`. bash turns on each option that
// SHELLOPTS names (set -o names) and BASHOPTS names (shopt names) in its environment, and
// enters POSIX mode where POSIXLY_CORRECT is in it (bash 5.3 variables.c
// initialize_shell_variables, parse_shellopts, parse_bashopts; probed). sh as bash reads
// them too, while dash reads none, so in 'posix' a name they give may turn the option on.
// A value the walk does not know, or an environment whose rest may hold them, may name any.
// zsh and mksh read no option from the environment.
export function startOptions(
  variant: ShellVariant,
  environment: Environment,
): ShellOptions {
  const options = defaults(variant);
  if (!isBashOptions(options)) return options;
  const read = (name: string): ((option: string) => OptionState) => {
    const value = environment.variables.get(name);
    if (
      value?.kind === 'unset' ||
      (value === undefined && environment.rest === 'unset')
    )
      return () => false;
    if (value?.kind !== 'set') return () => null;
    const names = value.value.split(':');
    return (option) => names.includes(option);
  };
  const shellopts = read('SHELLOPTS');
  const bashopts = read('BASHOPTS');
  const posixly = environment.variables.get('POSIXLY_CORRECT');
  const turns = (on: OptionState): OptionState => {
    if (on === false) return false;
    return on === true && variant === 'bash' ? true : null;
  };
  const posixSet = turns(shellopts('posix'));
  let posix: OptionState = false;
  if (variant === 'posix' || posixSet === true || posixly?.kind === 'set')
    posix = true;
  else if (posixSet === null || given(posixly, environment.rest)) posix = null;
  return {
    ...options,
    allexport: turns(shellopts('allexport')),
    errexit: turns(shellopts('errexit')),
    physical: turns(shellopts('physical')),
    posix,
    cdableVars: turns(bashopts('cdable_vars')),
    lastpipe: turns(bashopts('lastpipe')),
    nocasematch: turns(bashopts('nocasematch')),
    privileged: turns(shellopts('privileged')),
  };
}

// The options of a shell that starts with `flags` (see shellFlags in option-commands.ts)
// from the options its environment gives. bash reads SHELLOPTS, BASHOPTS and
// POSIXLY_CORRECT after its flags, so an option they turn on stays on whatever a flag
// says (probed: `env SHELLOPTS=physical bash +P`, `env BASHOPTS=cdable_vars bash +O
// cdable_vars` and `env POSIXLY_CORRECT=1 bash +o posix` keep each on). sourcepath is on
// as bash starts, and BASHOPTS, which an exported mirror names it in, may turn it back on
// after a flag turned it off, so a flag that changes it leaves it unknown. A privileged
// shell ignores BASHOPTS, and one that -p made privileged SHELLOPTS too, but not
// POSIXLY_CORRECT (probed: `env SHELLOPTS=privileged BASHOPTS=lastpipe bash`, `env
// SHELLOPTS=errexit bash -p` and `env BASHOPTS=cdable_vars bash -p` leave each off, `env
// POSIXLY_CORRECT=1 bash -p` is in POSIX mode), so where it may be privileged an option
// its environment may turn on is unknown unless a flag turned it on.
export function flagged(
  start: ShellOptions,
  flags: (options: ShellOptions) => ShellOptions,
): ShellOptions {
  const options = flags(start);
  if (options.variant === 'zsh' || options.variant === 'mksh') return options;
  if (start.variant === 'zsh' || start.variant === 'mksh') return options;
  // The options the flags give on their own, from none the environment gives.
  const own = flags(defaults(start.variant));
  if (!isBashOptions(own)) return options;
  const plain = (given: OptionState, set: OptionState): OptionState => {
    if (given === true) return true;
    return given === null && set !== true ? null : set;
  };
  const privileged = plain(start.privileged, options.privileged);
  const keep = (field: Exclude<BashField, 'privileged' | 'sourcepath'>) => {
    const given = start[field];
    if (given === false || privileged === false)
      return plain(given, options[field]);
    return own[field] === true ? true : null;
  };
  return {
    ...options,
    privileged,
    allexport: keep('allexport'),
    errexit: keep('errexit'),
    physical: keep('physical'),
    posix: keep('posix'),
    cdableVars: keep('cdableVars'),
    lastpipe: keep('lastpipe'),
    nocasematch: keep('nocasematch'),
    sourcepath:
      options.sourcepath === start.sourcepath ? start.sourcepath : null,
  };
}

// Whether the environment may give a variable it does not give for sure.
const given = (
  value: EnvironmentValue | undefined,
  rest: Environment['rest'],
): boolean =>
  value === undefined
    ? rest === 'unknown'
    : value.kind === 'unknown' || value.kind === 'maybe-unset';

// The option a `set` letter names in each variant: bash's -a and -P, zsh's -a, -w
// (chase_links), -T (cdable_vars), -f (no_rcs, so -f turns rcs off) and -Q (path_dirs),
// mksh's -a (bash 5.3 set.def, zsh 5.9.1 Src/options.c optletters). zsh with sh_option_letters reads ksh's letters, where only -a names an
// option held here (zshoptions(1) SINGLE LETTER OPTIONS, sh/ksh emulation set).
const LETTERS: Readonly<
  Record<ShellVariant | 'zsh-sh', Readonly<Record<string, Field>>>
> = {
  bash: { a: 'allexport', e: 'errexit', P: 'physical', p: 'privileged' },
  posix: { a: 'allexport', e: 'errexit', P: 'physical', p: 'privileged' },
  mksh: { a: 'allexport', e: 'errexit' },
  zsh: {
    a: 'allexport',
    e: 'errexit',
    w: 'chaseLinks',
    T: 'cdableVars',
    f: 'rcs',
    Q: 'pathDirs',
    y: 'shWordSplit',
    p: 'privileged',
  },
  'zsh-sh': { a: 'allexport', e: 'errexit', p: 'privileged' },
};

// The field a `set -o` name, a shopt name or a setopt name sets, and whether the name
// turns it on. zsh ignores case and each `_` in a name, and reads a `no` before it as the
// other way (Src/options.c optlookup); a `-` makes the name one zsh does not have
// (probed: `setopt chase-links` is "no such option"), and only the long options of its
// command line read a `-` as `_` (see shellFlags).
function named(
  variant: ShellVariant,
  name: string,
  kind: NameKind,
): { readonly field: Field; readonly on: boolean } | undefined {
  if (variant === 'zsh') {
    const plain = name.toLowerCase().replaceAll('_', '');
    const field = ZSH_NAMES[plain];
    if (field !== undefined) return { field, on: true };
    const negated = plain.startsWith('no')
      ? ZSH_NAMES[plain.slice(2)]
      : undefined;
    return negated === undefined ? undefined : { field: negated, on: false };
  }
  const table = kind === 'shopt' ? BASH_SHOPT : BASH_SET;
  const field = variant === 'mksh' && kind !== 'set' ? undefined : table[name];
  if (field === undefined || (variant === 'mksh' && field === 'posix'))
    return undefined;
  return { field, on: true };
}

const BASH_SET: Readonly<Record<string, Field>> = {
  allexport: 'allexport',
  errexit: 'errexit',
  physical: 'physical',
  posix: 'posix',
  privileged: 'privileged',
};
const BASH_SHOPT: Readonly<Record<string, Field>> = {
  cdable_vars: 'cdableVars',
  lastpipe: 'lastpipe',
  sourcepath: 'sourcepath',
  nocasematch: 'nocasematch',
};
// zsh's names of the options held here, each folded as optlookup folds it, with the one
// alias of OPTION ALIASES in zshoptions(1) that names one of them: physical is
// chase_links (ksh and bash compatibility).
const ZSH_NAMES: Readonly<Record<string, Field>> = {
  allexport: 'allexport',
  errexit: 'errexit',
  chaselinks: 'chaseLinks',
  physical: 'chaseLinks',
  shoptionletters: 'shOptionLetters',
  chasedots: 'chaseDots',
  cdablevars: 'cdableVars',
  magicequalsubst: 'magicEqualSubst',
  localoptions: 'localOptions',
  rcs: 'rcs',
  posixbuiltins: 'posixBuiltins',
  pathdirs: 'pathDirs',
  equals: 'equals',
  shwordsplit: 'shWordSplit',
  globsubst: 'globSubst',
  privileged: 'privileged',
};

// The options after a `set -LETTER` (on) or `set +LETTER` (off).
export const setLetter = (
  options: ShellOptions,
  letter: string,
  on: boolean,
): ShellOptions => {
  if (options.variant !== 'zsh') {
    const field = LETTERS[options.variant][letter];
    return field === undefined ? options : write(options, field, on);
  }
  const zsh = LETTERS.zsh[letter];
  const ksh = LETTERS['zsh-sh'][letter];
  const { shOptionLetters } = options;
  if (zsh === ksh || shOptionLetters !== null) {
    const field = shOptionLetters === true ? ksh : zsh;
    // zsh's -f names no_rcs: it turns rcs the other way.
    return field === undefined
      ? options
      : write(options, field, field === 'rcs' ? !on : on);
  }
  // The letter table is not known: the option either table names may change.
  let changed: ShellOptions = options;
  for (const field of [zsh, ksh])
    if (field !== undefined) changed = write(changed, field, null);
  return changed;
};

// Where a name comes from: `set -o` (and setopt), `shopt -s`, or `shopt -so`.
export type NameKind = 'set' | 'shopt' | 'shopt-o';

// The options after `set -o NAME` (on) or `set +o NAME` (off), zsh's setopt and unsetopt,
// and `shopt -s` or `-u` (`shopt`); null for a name the walk does not know, which may name
// any. In sh, which may be dash, a `set` that dash does not take ends the shell (a special
// builtin's error), so only bash runs on; dash has no shopt and runs on with the option as
// it was, so it may be either.
export function setNamed(
  options: ShellOptions,
  name: string | null,
  on: boolean,
  kind: NameKind = 'set',
): ShellOptions {
  if (name === null) return forgetNamed(options, kind);
  const found = named(options.variant, name, kind);
  if (found === undefined) return options;
  const state = found.on === on;
  const dashLacks = options.variant === 'posix' && kind !== 'set';
  return write(
    options,
    found.field,
    dashLacks && stateOf(options, found.field) !== state ? null : state,
  );
}

// The options a name the walk does not know may set: in bash a shopt name only shopt's
// options, and a set -o name only set's; in zsh and mksh any.
export function forgetNamed(
  options: ShellOptions,
  kind: NameKind,
): ShellOptions {
  if (!isBashOptions(options)) return forgetOptions(options);
  return kind === 'shopt'
    ? {
        ...options,
        cdableVars: null,
        lastpipe: null,
        sourcepath: null,
        nocasematch: null,
      }
    : {
        ...options,
        allexport: null,
        errexit: null,
        physical: null,
        posix: null,
        privileged: null,
      };
}

// The options a function's return gives back from `saved`: zsh's local_options gives back
// every option (zshoptions(1) LOCAL_OPTIONS); bash's `local -` only those `set` changes,
// so shopt's stay as they are `now` (bash(1) `local`; probed: `f() { local -; shopt -s
// cdable_vars; }; f` keeps cdable_vars on).
export function restored(saved: ShellOptions, now: ShellOptions): ShellOptions {
  if (isBashOptions(saved) && isBashOptions(now))
    return {
      ...saved,
      cdableVars: now.cdableVars,
      lastpipe: now.lastpipe,
      sourcepath: now.sourcepath,
      nocasematch: now.nocasematch,
    };
  return saved;
}

// Whether cd goes by the links on disk, and whether a `..` does: bash's and mksh's
// physical for both, zsh's chase_links for both and chase_dots for `..` alone.
export function chases(options: ShellOptions): {
  readonly links: OptionState;
  readonly dots: OptionState;
} {
  if (options.variant !== 'zsh')
    return { links: options.physical, dots: options.physical };
  const { chaseLinks, chaseDots } = options;
  let dots: OptionState = null;
  if (chaseLinks === true || chaseDots === true) dots = true;
  else if (chaseLinks === false && chaseDots === false) dots = false;
  return { links: chaseLinks, dots };
}

// Whether a cd to a name that is no folder may go where a variable of that name says.
export const cdableVars = (options: ShellOptions): OptionState =>
  options.variant === 'mksh' ? false : options.cdableVars;
