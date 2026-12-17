// The commands that set shell options, each read with its real argument grammar through
// getopt.ts (ADR 0011): bash's set (set.def) and shopt (shopt.def), dash's set, zsh's set,
// setopt, unsetopt and emulate (Src/builtin.c bin_set, bin_setopt, bin_emulate), and the
// flags a shell starts with (bash shell.c parse_shell_options, zsh Src/init.c
// parseopts). Each takes the words of the command, its name first, each null where the
// walk does not know it, and gives the options after it.
import {
  type Grammar,
  type Option,
  type Token,
  readOptions,
} from './getopt.ts';
import {
  type ShellOptions,
  ZSH_DEFAULTS,
  type ZshOptions,
  forgetNamed,
  forgetOptions,
  setLetter,
  setNamed,
} from './options.ts';
import type { ShellVariant } from './shell-variant.ts';

export type Words = readonly (string | null)[];

// What getopt reads of `words` after the name, or 'unknown' where the options run up to a
// word the walk does not know, which may be an option too.
function read(
  grammar: Grammar,
  words: Words,
): ReturnType<typeof readOptions> | 'unknown' {
  const tokens = words.map((value) => ({ written: value ?? '', value }));
  const options = readOptions(grammar, tokens, 1);
  if (options.kind !== 'options') return options;
  const ended = words[options.at - 1] === '--' && options.at - 1 >= 1;
  return words[options.at] === null && !ended ? 'unknown' : options;
}

// bash 5.3's `set` letters (flags.c shell_flags, probed: each other letter is "invalid
// option"; -i is refused by set.def), and `o;`, whose name is the rest of the cluster or
// else the next word unless it starts with `-` (bashgetopt.c).
const BASH_LETTERS = 'abefhkmnprtuvxBCEHPT';
const BASH_SET: Grammar = {
  short: `${BASH_LETTERS}o;`,
  long: [],
  permute: false,
  plus: true,
};

// bash 5.3's `set -o` names (`set -o`, probed).
const BASH_SET_NAMES: ReadonlySet<string> = new Set([
  'allexport',
  'braceexpand',
  'emacs',
  'errexit',
  'errtrace',
  'functrace',
  'hashall',
  'histexpand',
  'history',
  'ignoreeof',
  'interactive-comments',
  'keyword',
  'monitor',
  'noclobber',
  'noexec',
  'noglob',
  'nolog',
  'notify',
  'nounset',
  'onecmd',
  'physical',
  'pipefail',
  'posix',
  'privileged',
  'verbose',
  'vi',
  'xtrace',
]);

// bash's `set`: set.def reads every word with getopt first and changes nothing where one is
// an option it does not take (-i too); then it reads the words again, in order: each
// letter turns its option on (`-`) or off (`+`), and `-o` takes the next word as a name,
// unless there is none or it starts with `-` or `+`, when it lists the options. A name
// bash does not have stops it there, with the options before it changed (probed: `set -o
// posix -o bogus` leaves posix on, `set -o posix -Z` leaves it off).
function bashSet(
  options: ShellOptions,
  words: Words,
): ShellOptions | 'refused' {
  const checked = read(BASH_SET, words);
  if (checked === 'unknown') return forgetNamed(options, 'set');
  if (checked.kind === 'unknown-option') return 'refused';
  let changed = options;
  for (let at = 1; at < words.length; at += 1) {
    const word = words[at];
    if (word === null) return forgetNamed(changed, 'set');
    if (word === undefined || word === '-' || word === '--') break;
    if (!/^[-+]/.test(word)) break;
    const on = word.startsWith('-');
    for (const letter of word.slice(1)) {
      if (letter !== 'o') {
        if (!BASH_LETTERS.includes(letter)) return changed;
        changed = setLetter(changed, letter, on);
        continue;
      }
      const name = words[at + 1];
      if (name === null) return forgetNamed(changed, 'set');
      if (name === undefined || name === '' || /^[-+]/.test(name)) continue;
      at += 1;
      if (!BASH_SET_NAMES.has(name)) return changed;
      changed = setNamed(changed, name, on);
    }
  }
  return changed;
}

// dash 0.5.13's `set` letters and `-o` names (probed); a `set` dash does not take is a
// special builtin's error, which ends dash.
const DASH_SET: Grammar = {
  short: 'abefimsuvxCEIVo:',
  long: [],
  permute: false,
  plus: true,
};
const DASH_SET_NAMES: ReadonlySet<string> = new Set([
  'errexit',
  'noglob',
  'ignoreeof',
  'interactive',
  'monitor',
  'noexec',
  'stdin',
  'xtrace',
  'verbose',
  'vi',
  'emacs',
  'noclobber',
  'allexport',
  'notify',
  'nounset',
  'nolog',
  'pipefail',
  'debug',
]);

// The options after dash's `set`, or 'refused' where dash ends. Of the options held here
// dash has only allexport and errexit.
function dashSet(
  options: ShellOptions,
  words: Words,
): ShellOptions | 'refused' {
  const checked = read(DASH_SET, words);
  if (checked === 'unknown') return forgetNamed(options, 'set');
  if (checked.kind === 'unknown-option') return 'refused';
  let changed = options;
  for (const option of checked.options) {
    const on = option.sign === '-';
    if (option.name !== '-o') {
      if (option.name === '-a' || option.name === '-e')
        changed = setLetter(changed, option.name.slice(1), on);
      continue;
    }
    if (option.value === null) {
      if (words[option.at + 1] === undefined) continue;
      return forgetNamed(changed, 'set');
    }
    if (!DASH_SET_NAMES.has(option.value)) return 'refused';
    if (option.value === 'allexport' || option.value === 'errexit')
      changed = setNamed(changed, option.value, on);
  }
  return changed;
}

// `set` in bash, in sh (bash in POSIX mode or dash) and in mksh. In sh a `set` one of the
// two shells refuses ends that shell, as a special builtin's error does in POSIX mode,
// so the other one's options are the ones the line runs on with. mksh was not probed: a
// letter or name it may not have is passed over.
export function setCommand(options: ShellOptions, words: Words): ShellOptions {
  if (options.variant === 'zsh') return zshSet(options, words);
  if (options.variant === 'mksh') return mkshSet(options, words);
  const bash = bashSet(options, words);
  if (options.variant === 'bash') return bash === 'refused' ? options : bash;
  const dash = dashSet(options, words);
  if (bash === 'refused') return dash === 'refused' ? options : dash;
  return bash;
}

function mkshSet(options: ShellOptions, words: Words): ShellOptions {
  let changed = options;
  for (let at = 1; at < words.length; at += 1) {
    const word = words[at];
    if (word === null) return forgetOptions(changed);
    if (word === undefined || !/^[-+][^-+]/.test(word)) break;
    const on = word.startsWith('-');
    for (const letter of word.slice(1)) {
      changed = setLetter(changed, letter, on);
      if (letter !== 'o') continue;
      at += 1;
      const name = words[at];
      if (name !== undefined) changed = setNamed(changed, name, on);
    }
  }
  return changed;
}

// bash's shopt: getopt "psuoq" reads its flags up to the first word that is no flag, and
// every word after them is a name (shopt.def; probed: `shopt -s cdable_vars -q` sets
// cdable_vars and calls -q a bad name). A flag it does not take, or -s with -u, changes
// nothing; a name it does not have is passed over. With -o the names are set's. zsh and
// mksh have no shopt.
const SHOPT: Grammar = { short: 'psuoq', long: [], permute: false };

export function shoptCommand(
  options: ShellOptions,
  words: Words,
): ShellOptions {
  if (options.variant === 'zsh' || options.variant === 'mksh') return options;
  const flags = read(SHOPT, words);
  if (flags === 'unknown') return forgetOptions(options);
  if (flags.kind === 'unknown-option') return options;
  const has = (flag: string) => flags.options.some(({ name }) => name === flag);
  if (has('-s') === has('-u')) return options;
  const kind = has('-o') ? 'shopt-o' : 'shopt';
  let changed: ShellOptions = options;
  for (const name of words.slice(flags.at))
    changed = setNamed(changed, name, has('-s'), kind);
  return changed;
}

// The letters zsh 5.9.1 takes in `set`, setopt and its command line, of its own table and
// of ksh's (zshoptions(1) SINGLE LETTER OPTIONS, probed: b c j q z are "bad option" in
// zsh's table, b is notify in ksh's).
const ZSH_LETTERS = '0123456789BCDEFGHIJKLMNOPQRSTUVWXYZabdefghiklmnprtuvwxy';

// What an `-o` read by getopt names: the name, 'lists' where no word follows (the shell
// prints its options), or null where the walk does not know the word.
const optionName = (option: Option, words: Words): string | null | 'lists' =>
  option.value ?? (words[option.at + 1] === undefined ? 'lists' : null);

// zsh's `set`: each letter of a `-` or `+` cluster as it comes, and `-o`, whose name is
// the rest of the cluster or else the next word (bin_set; probed: `set -ochaselinks`
// turns chase_links on). -A names an array and ends the options, -s sorts the
// arguments. A letter zsh does not take is an error that ends the line.
const ZSH_SET: Grammar = {
  short: `${ZSH_LETTERS.replace('A', '').replace('s', '')}o:A:s`,
  long: [],
  permute: false,
  plus: true,
};

function zshSet(options: ZshOptions, words: Words): ShellOptions {
  const parsed = read(ZSH_SET, words);
  if (parsed === 'unknown' || parsed.kind === 'unknown-option')
    return forgetOptions(options);
  let changed: ShellOptions = options;
  for (const option of parsed.options) {
    if (option.name === '-A') break;
    changed = zshOption(changed, option, option.sign === '-', words);
  }
  return changed;
}

// The options after one option zsh's set, setopt or emulate read: a letter, or `-o NAME`.
function zshOption(
  options: ShellOptions,
  option: Option,
  on: boolean,
  words: Words,
): ShellOptions {
  if (option.name !== '-o') return setLetter(options, option.name.slice(1), on);
  const name = optionName(option, words);
  return name === 'lists' ? options : setNamed(options, name, on);
}

// zsh's setopt and unsetopt (bin_setopt): the letters of `-` and `+` clusters (unsetopt
// turns each the other way), `-o NAME` as in set, then every word after the options is
// a name (probed: `setopt chaselinks -w` calls -w no option). With -m each name is a
// pattern, which may match any option. A letter zsh does not take is passed over with a
// warning, which the walk reads as any option changing.
const ZSH_SETOPT: Grammar = {
  short: `${ZSH_LETTERS.replace('m', '')}o:m`,
  long: [],
  permute: false,
  plus: true,
};

export function setoptCommand(
  options: ZshOptions,
  words: Words,
  setopt: boolean,
): ShellOptions {
  const flags = read(ZSH_SETOPT, words);
  if (flags === 'unknown' || flags.kind === 'unknown-option')
    return forgetOptions(options);
  let changed: ShellOptions = options;
  let patterns = false;
  for (const option of flags.options) {
    if (option.name === '-m') patterns = true;
    else
      changed = zshOption(
        changed,
        option,
        (option.sign === '-') === setopt,
        words,
      );
  }
  for (const name of words.slice(flags.at))
    changed = patterns
      ? forgetOptions(changed)
      : setNamed(changed, name, setopt);
  return changed;
}

// zsh's emulate (bin_emulate): -l, -L and -R before the mode; with -l it only lists. The
// mode sh, ksh, csh or zsh turns off each option held here, as none is on by default in
// any emulation (the <C> <K> <S> <Z> defaults of zshoptions(1); probed with and without
// -R), but sh and ksh turn sh_option_letters on, ksh and -L turn local_options on, and zsh
// turns equals on (<Z>; probed: `emulate csh; echo =ls` prints =ls); sh and ksh turn
// sh_word_split on, and every mode but zsh glob_subst (<K> <S>, <C> <K> <S>).
// After the mode come options as setopt takes them, and -c, whose command runs in the
// mode, after which every option is what it was before the emulate (zshbuiltins(1)
// `emulate`; probed: `emulate zsh -c 'setopt chaselinks'` leaves chase_links off). A flag
// zsh does not take changes nothing.
const EMULATE_FLAGS: Grammar = { short: 'lLR', long: [], permute: false };
const EMULATE_OPTIONS: Grammar = {
  short: `${ZSH_LETTERS.replace('c', '')}o:c:`,
  long: [],
  permute: false,
  plus: true,
};

// The letters emulate takes in each table, probed with `emulate zsh +X` in zsh and after
// `emulate sh`; parseopts reads the letters after the mode in the table of the shell that
// runs emulate (optlookupc reads the live sh_option_letters), and a letter that table
// refuses is "bad option", which changes nothing and runs no -c command (probed: from zsh
// `emulate sh -w` turns chase_links on, after `emulate sh` `emulate zsh -w` is refused).
const EMULATE_ZSH_LETTERS =
  '0123456789BCDEFGHIJKLMNOPQRSTUVWXYZabdefghiklmnprstuvwxy';
const EMULATE_KSH_LETTERS = 'CTXabefilmnprstuvx';

// What an emulate does: it sets the options, or with -c runs a command with `options`
// and then gives back the ones before it; `text` is null where the walk does not know
// the command, or whether emulate runs it. Where a word the walk does not know stands
// before the -c or among the options (`emulate $x sh -c 'rm -rf /x'`), the -c a later
// word gives may run: `may-run` holds each such text (null: one the walk does not know),
// any one of which, or none, runs with options the walk does not know, after which they
// are unknown too.
export type Emulated =
  | { readonly kind: 'sets'; readonly options: ShellOptions }
  | {
      readonly kind: 'runs';
      readonly options: ShellOptions;
      readonly text: string | null;
    }
  | {
      readonly kind: 'may-run';
      readonly options: ShellOptions;
      readonly texts: readonly [string | null, ...(string | null)[]];
    };

// The -c texts of an emulate whose words the walk does not all know: a word it does not
// know may stand for any words or none, so zsh may read its options from any word on
// (probed: `emulate $x sh -c 'rm -rf /x'` runs rm where x is empty or -R, `x=(-c 'rm -rf
// /x'); emulate sh $x` runs rm), and each -c read from one takes the word after it.
function laterCommands(options: ZshOptions, words: Words): Emulated {
  const forgotten = forgetOptions(options);
  const tokens = words.map((value) => ({ written: value ?? '', value }));
  const texts = new Map<number, string | null>();
  for (let from = 1; from < words.length; from += 1) {
    const read = readOptions(EMULATE_OPTIONS, tokens, from);
    if (read.kind !== 'options') continue;
    for (const option of read.options)
      if (option.name === '-c' && option.next <= words.length)
        texts.set(option.at, option.value);
  }
  const [first, ...more] = texts.values();
  return first === undefined
    ? { kind: 'sets', options: forgotten }
    : { kind: 'may-run', options: forgotten, texts: [first, ...more] };
}

export function emulateCommand(options: ZshOptions, words: Words): Emulated {
  const sets = (after: ShellOptions): Emulated => ({
    kind: 'sets',
    options: after,
  });
  const flags = read(EMULATE_FLAGS, words);
  if (flags === 'unknown') return laterCommands(options, words);
  if (flags.kind === 'unknown-option') return sets(options);
  const mode = words[flags.at];
  const has = (flag: string) => flags.options.some(({ name }) => name === flag);
  if (mode === undefined || has('-l')) return sets(options);
  if (mode === null) return laterCommands(options, words);
  const after = words.slice(flags.at);
  const rest = read(EMULATE_OPTIONS, after);
  if (rest === 'unknown') return laterCommands(options, words);
  if (rest.kind === 'unknown-option') return sets(forgetOptions(options));
  if (rest.at < after.length) return sets(forgetOptions(options));
  const live = options.shOptionLetters;
  let emulated: ZshOptions = {
    ...ZSH_DEFAULTS,
    localOptions: has('-L') || mode === 'ksh',
    shOptionLetters: mode === 'sh' || mode === 'ksh',
    posixBuiltins: mode === 'sh' || mode === 'ksh',
    equals: mode === 'zsh',
    shWordSplit: mode === 'sh' || mode === 'ksh',
    globSubst: mode !== 'zsh',
    // Without -R emulate changes only the options of portability, not rcs; with -R it
    // resets the rest too, which the walk has not probed for rcs.
    rcs: has('-R') ? null : options.rcs,
  };
  // zsh takes any mode, by its first letter after an `r` (probed: `emulate bash` is sh,
  // `emulate foo` zsh); the walk reads the four names, and with any other the options
  // are unknown, while -c runs its command.
  const named = ['sh', 'ksh', 'csh', 'zsh'].includes(mode);
  let unknown = false;
  for (const option of rest.options) {
    if (option.name === '-c') continue;
    const on = option.sign === '-';
    if (option.name === '-o') {
      const changed = zshOption(emulated, option, on, after);
      if (changed.variant === 'zsh') emulated = changed;
      continue;
    }
    const letter = option.name.slice(1);
    const zsh = EMULATE_ZSH_LETTERS.includes(letter);
    const ksh = EMULATE_KSH_LETTERS.includes(letter);
    const takes = live === null ? (zsh === ksh ? zsh : null) : live ? ksh : zsh;
    if (takes === false) return sets(options);
    if (takes === null) unknown = true;
    const changed = setLetter(
      { ...emulated, shOptionLetters: live },
      letter,
      on,
    );
    if (changed.variant === 'zsh')
      emulated = { ...changed, shOptionLetters: emulated.shOptionLetters };
  }
  const command = rest.options.find(({ name }) => name === '-c');
  if (command !== undefined)
    return {
      kind: 'runs',
      options: unknown || !named ? forgetOptions(emulated) : emulated,
      text: unknown ? null : command.value,
    };
  return sets(unknown || !named ? forgetOptions(options) : emulated);
}

// What a shell's own words before its script say: whether -c runs a string, whether -s
// (or no operand) reads its script from stdin, the index of its first operand, the mode
// zsh's --emulate names (null where a word may name any), whether a word the walk does
// not know may be any option, the startup files it reads (see Starts), and the options it
// starts with, from the options its environment gives.
export interface ShellFlags {
  readonly runsString: boolean;
  readonly readsStdin: boolean;
  readonly operand: number | undefined;
  readonly emulation: string | null;
  readonly unknown: boolean;
  readonly starts: Starts;
  readonly options: (start: ShellOptions) => ShellOptions;
}

// What a shell's flags say of the startup files it reads, by variant: whether it is a
// login shell (-l, --login, zsh's -o login) and whether it is interactive (-i, zsh's -o
// interactive); in bash, sh and zsh whether it runs privileged (-p, -o privileged), which
// skips bash's BASH_ENV and ENV and zsh's files in ZDOTDIR or HOME (probed: `bash -p`,
// `zsh -p`); bash's and sh's --noprofile, which skips the login files; and bash's --norc,
// which skips the bashrc files, and --rcfile FILE (or --init-file FILE), read in place of
// ~/.bashrc. Each is null where a word the walk does not know may set it (bash(1)
// INVOCATION; probed on bash 5.3.9 and zsh 5.9.1).
export type Starts = BashStarts | ShStarts | ZshStarts | MkshStarts;

interface ShellStarts {
  readonly login: boolean | null;
  readonly interactive: boolean | null;
}

export interface BashStarts extends ShellStarts {
  readonly variant: 'bash';
  readonly privileged: boolean | null;
  readonly noprofile: boolean;
  readonly norc: boolean;
  readonly rcfile: string | null | undefined;
}

export interface ShStarts extends ShellStarts {
  readonly variant: 'posix';
  readonly privileged: boolean | null;
  readonly noprofile: boolean;
}

export interface ZshStarts extends ShellStarts {
  readonly variant: 'zsh';
  readonly privileged: boolean | null;
}

export interface MkshStarts extends ShellStarts {
  readonly variant: 'mksh';
}

type Change = (options: ShellOptions) => ShellOptions;

// The Starts of `variant` from what the flags gave.
function starts(
  variant: ShellVariant,
  shell: ShellStarts,
  privileged: boolean | null,
  bash: Pick<BashStarts, 'noprofile' | 'norc' | 'rcfile'>,
): Starts {
  switch (variant) {
    case 'bash':
      return { variant, ...shell, privileged, ...bash };
    case 'posix':
      return { variant, ...shell, privileged, noprofile: bash.noprofile };
    case 'zsh':
      return { variant, ...shell, privileged };
    case 'mksh':
      return { variant, ...shell };
  }
}

// A long option of bash that takes the next word as its value.
const BASH_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  '--rcfile',
  '--init-file',
]);

// The written start of a word whose value the walk does not know and whose first field
// still starts with neither `-` nor `+`: a literal character, or a tilde-prefix, which
// gives a home folder, a pathname (bash(1) Tilde Expansion: HOME's value or the passwd
// entry's folder; sshd sets HOME to the passwd entry's on another machine). Not an
// expansion, a quote, a pattern or a brace, whose field may start with `-`.
const SCRIPT_FILE = /^[^-+$`"'\\*?[{]/;

// The flags of a shell started by `words` (its name first). bash reads its long options
// first, then `-` and `+` clusters, where each -o and -O takes the next word as a name, a
// set -o name for -o and a shopt name for -O (shell.c; probed: `bash -oa physical` sets
// both, `bash -ophysical` takes "-c" as the name); zsh's -O is the letter of correct_all
// and takes no word (probed: `zsh -O -c 'pwd'` runs pwd). zsh reads --emulate first, then long
// options, which name an option with `-` read as `_` (`--chase-links`, `--no-chaselinks`,
// `+-chaselinks` off), and clusters, where -o takes the rest of the cluster or else the
// next word (Src/init.c parseopts; probed: `zsh -ochaselinks`). A word the walk does not
// know may be any option or none: the shell may still run the -c word or stdin after it,
// so the walk reads on past it, unless its written text starts with a character that no
// option word starts with (see SCRIPT_FILE): then it is the script file, as a known word
// that starts with no `-` or `+` is (#9051: `ssh h 'bash ~/x.sh'`). After -c it is the
// script.
export function shellFlags(
  variant: ShellVariant,
  tokens: readonly Token[],
): ShellFlags {
  const words: Words = tokens.map(({ value }) => value);
  const changes: Change[] = [];
  let runsString = false;
  let readsStdin = false;
  let unknown = false;
  let login: boolean | null = false;
  let interactive: boolean | null = false;
  let privileged: boolean | null = false;
  let noprofile = false;
  let norc = false;
  let rcfile: string | null | undefined;
  let operand: number | undefined;
  let emulation: string | null = 'zsh';
  let i = 1;
  // The option names of login and interactive in zsh, and of privileged in bash and zsh,
  // which -o and zsh's long options name (zsh(1) INVOCATION); a name the walk does not know
  // may be any of them.
  const named = (name: string | null | undefined, on: boolean): void => {
    if (name === undefined) return;
    const zshOn = on && variant === 'zsh';
    if (name === null) {
      privileged = null;
      if (zshOn) {
        login = null;
        interactive = null;
      }
      return;
    }
    const plain = name.toLowerCase().replaceAll('_', '');
    if (plain === 'privileged') privileged = on;
    if (zshOn && plain === 'login') login = true;
    if (zshOn && plain === 'interactive') interactive = true;
  };
  if (variant === 'zsh' && words[1] === '--emulate') {
    const mode = words[2];
    emulation = mode ?? null;
    changes.push((options) =>
      options.variant === 'zsh'
        ? emulateCommand(options, ['emulate', mode ?? null]).options
        : options,
    );
    i = 3;
  }
  for (; i < words.length; i += 1) {
    const word = words[i];
    if (word === null || word === undefined) {
      if (
        runsString ||
        word === undefined ||
        SCRIPT_FILE.test(tokens[i]!.written)
      ) {
        operand = i;
        break;
      }
      unknown = true;
      // It may be -l, -i or -p in each variant.
      login = null;
      interactive = null;
      privileged = null;
      readsStdin = true;
      emulation = null;
      changes.push(forgetOptions);
      continue;
    }
    if (word === '--' || word === '-') {
      operand = i + 1;
      break;
    }
    if (BASH_VALUE_OPTIONS.has(word)) {
      if (variant === 'bash') rcfile = words[i + 1] ?? null;
      i += 1;
      continue;
    }
    if (/^(?:--|\+-)[A-Za-z]/.test(word)) {
      if (word === '--posix' && variant !== 'zsh')
        changes.push((options) => setNamed(options, 'posix', true));
      if (word === '--login' && variant !== 'zsh') login = true;
      if (word === '--noprofile' && variant !== 'zsh') noprofile = true;
      if (word === '--norc' && variant !== 'zsh') norc = true;
      if (variant === 'zsh') {
        const name = word.slice(2).replaceAll('-', '_');
        named(name, word.startsWith('--'));
        changes.push((options) =>
          setNamed(options, name, word.startsWith('--')),
        );
      }
      continue;
    }
    if (!/^[-+]./.test(word)) {
      operand = i;
      break;
    }
    const on = word.startsWith('-');
    let taken = 0;
    for (let k = 0; k < word.length - 1; k += 1) {
      const letter = word[k + 1]!;
      if (letter === 'c' && on) runsString = true;
      else if (letter === 's' && on) readsStdin = true;
      else if (letter === 'o' && variant === 'zsh') {
        const rest = word.slice(k + 2);
        const name = rest === '' ? words[i + 1 + taken] : rest;
        if (rest === '') taken += 1;
        named(name, on);
        if (name !== undefined)
          changes.push((options) => setNamed(options, name, on));
        break;
      } else if (letter === 'o' || (letter === 'O' && variant !== 'zsh')) {
        const name = words[i + 1 + taken];
        taken += 1;
        if (letter === 'o') named(name, on);
        if (name !== undefined)
          changes.push((options) =>
            setNamed(options, name, on, letter === 'O' ? 'shopt' : 'set'),
          );
      } else {
        // -l and -i make a login and an interactive shell in each variant, and -p a
        // privileged one.
        if (letter === 'l' && on) login = true;
        if (letter === 'i' && on) interactive = true;
        if (letter === 'p') privileged = on;
        changes.push((options) => setLetter(options, letter, on));
      }
    }
    i += taken;
  }
  return {
    runsString,
    readsStdin,
    operand,
    emulation,
    unknown,
    starts: starts(variant, { login, interactive }, privileged, {
      noprofile,
      norc,
      rcfile,
    }),
    options: (start) =>
      changes.reduce((options, change) => change(options), start),
  };
}

// The array that zsh's and mksh's `set -A NAME WORD…` writes: NAME holds the words after
// it, and with `+A` they replace only its first elements (see ElementsWrite); an -s
// before it sorts them, in an order the walk leaves unknown (zsh 5.9.1 bin_set, mksh R59c
// c_set; probed: `set -sA x c b a` holds a b c). zsh's -A ends the options, so each word
// after NAME is an element (probed: `set -A x -e b` holds -e b and leaves -e off); mksh
// reads options up to `--` or the first word that is none (probed: `set -A x -e b` holds
// b and turns -e on, `set -A x -- -a b` holds -a b).
export interface ArraySet {
  readonly name: string;
  readonly how: 'replace' | 'initial';
  readonly values: Words;
}

// The array a `set` writes, null where it writes none, or 'unknown' where a word the walk
// does not know may be -A or its NAME.
export function arraySet(
  variant: ShellVariant,
  words: Words,
): ArraySet | 'unknown' | null {
  if (variant !== 'zsh' && variant !== 'mksh') return null;
  let array: { name: string | null; how: ArraySet['how'] } | null = null;
  let sorted = false;
  let at = 1;
  for (; at < words.length; at += 1) {
    const word = words[at] ?? null;
    if (array !== null && variant === 'zsh') break;
    if (word === null) return 'unknown';
    if (word === '--' && variant === 'mksh') {
      at += 1;
      break;
    }
    if (!/^[-+]./.test(word)) break;
    for (let i = 1; i < word.length; i += 1) {
      const letter = word[i]!;
      if (letter === 's') sorted = true;
      else if (letter === 'o') {
        if (i + 1 === word.length) at += 1;
        break;
      } else if (letter === 'A') {
        const rest = word.slice(i + 1);
        const name = rest === '' ? words[(at += 1)] : rest;
        if (name === undefined) return null;
        array = { name, how: word.startsWith('-') ? 'replace' : 'initial' };
        break;
      }
    }
  }
  if (array === null) return null;
  if (array.name === null) return 'unknown';
  const values = words.slice(at);
  return {
    name: array.name,
    how: array.how,
    values: sorted ? values.map(() => null) : values,
  };
}
