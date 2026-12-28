import { nth } from './nth.ts';

// The option grammar of a program as getopt_long reads it: `short` is its optstring
// without the leading `+`, a letter followed by `:` takes a value in the rest of its word
// or the next word and by `::` only in the rest of its word; a `-` letter makes the word
// `-` an option (BSD getopt). `long` are the entries of its `struct option` array, each
// with the letter it stands for. `permute` says options are read after a word that is no
// option too, as glibc's getopt does unless the optstring starts with `+`;
// `owners-differ` says one owner's getopt permutes and another's does not, so a word that
// looks like an option after an operand may be either. A letter followed by `;` takes the
// rest of its word, or else the next word unless that word starts an option, with `-` or
// with `+` where `plus` (bash's internal_getopt, bashgetopt.c; probed: `set -a -o +Z`
// refuses +Z). `plus` says a word that starts with `+` is a cluster of
// options too, each turned the other way (bash's `set`, zsh's `set` and setopt).
export type Argument = 'none' | 'required' | 'optional' | 'unless-option';

export interface LongOption {
  readonly name: string;
  readonly arg: Argument;
  readonly alias?: string;
}

export interface Grammar {
  readonly short: string;
  readonly long: readonly LongOption[];
  readonly permute: boolean | 'owners-differ';
  readonly plus?: boolean;
}

// Tail-recursive, so an optstring as long as ssh's stays within the compiler's depth.
type Letters<S extends string, Found = never> = string extends S
  ? `-${string}`
  : S extends `${infer C}${infer R}`
    ? Letters<
        R,
        C extends ':' ? Found : Found | (C extends '-' ? '-' : `-${C}`)
      >
    : Found;

// The name of each option of a grammar: `-x` for a letter or the letter a long option
// stands for, `--name` for a long option that stands for none.
export type OptionName<G extends Grammar> =
  | Letters<G['short']>
  | `--${Exclude<G['long'][number], { readonly alias: string }>['name']}`
  | `-${Extract<G['long'][number], { readonly alias: string }>['alias']}`;

// What stands for an expansion in the `masked` text of a word: no word holds a NUL.
export const MASK = '\0';

// A word as the reader sees it: as written with its quotes taken off, and its value, null
// when the walk does not know it. `masked` is its value, or else the text that its own
// literals give, with a MASK for each expansion that may be empty (see maskedText).
export interface Token {
  readonly written: string;
  readonly masked: string;
  readonly value: string | null;
}

// An option read: its name (the letter a long option stands for, when it has one), the
// sign its word starts with, its value, the index of its word, the letters before it in
// that word, and the index of the word after it and its value.
export interface Option {
  readonly name: string;
  readonly sign: '-' | '+';
  readonly value: string | null;
  readonly at: number;
  readonly cluster: string;
  readonly next: number;
}

// What the options leave: the options in order, the words that are no option (only
// those before `at` when the grammar permutes), and the index after the options and a
// `--` that ends them; or an option the grammar does not have, with the options before it.
export type Read =
  | {
      readonly kind: 'options';
      readonly options: readonly Option[];
      readonly operands: readonly number[];
      readonly at: number;
    }
  | {
      readonly kind: 'unknown-option';
      readonly option: string;
      readonly options: readonly Option[];
    };

// A word with the quotes around all of it taken off.
export const unquote = (word: string): string =>
  word.replace(/^(['"])(.*)\1$/s, '$2');

const arguments_ = (short: string, letter: string): Argument | undefined => {
  const at = short.indexOf(letter);
  if (at === -1 || letter === ':' || letter === ';') return undefined;
  if (short[at + 1] === ';') return 'unless-option';
  if (short[at + 1] !== ':') return 'none';
  return short[at + 2] === ':' ? 'optional' : 'required';
};

// The written start of a word whose value the walk does not know and whose first field
// still starts with neither `-` nor `+`: a literal character, or a tilde-prefix, which
// gives a home folder, a pathname (bash(1) Tilde Expansion: HOME's value or the passwd
// entry's folder; sshd sets HOME to the passwd entry's on another machine), or a `{}`,
// which find replaces with a path that starts as its start point does. Not an expansion, a
// quote, a pattern or a brace expansion, whose field may start with `-`.
export const NO_OPTION = /^(?:\{\}|[^-+$`"'\\*?[{])/;

// Whether a word whose value the walk does not know may be an option.
export const mayBeOption = ({ value, written }: Token): boolean =>
  value === null && !NO_OPTION.test(unquote(written));

// Whether the value after an option's letter, by its masked text, may be empty.
const mayBeEmpty = (attached: string): boolean =>
  attached.replaceAll(MASK, '') === '';

// The options of `words` from `from` on, as getopt_long reads them with `grammar`, up to
// the first word that is no option (or past every such word when it permutes), or past
// `--`. A long option is read only by its full name: the abbreviations getopt_long takes
// are options the walk does not know. A long option written with a `=` has its value there, an
// empty one too (getopt_long(3) `--arg=param`; probed: `env --argv0= git push` runs git push).
// A short option takes the next word as its value where nothing follows its letter, so one
// whose attached value may be empty is unknown too: the walk cannot tell its value from the
// word after it (probed: `x=; env -u"$x" echo git push` runs git push).
export function readOptions(
  grammar: Grammar,
  words: readonly Token[],
  from: number,
): Read {
  const options: Option[] = [];
  const operands: number[] = [];
  const startsOption = grammar.plus === true ? /^[-+]/ : /^-/;
  let j = from;
  for (; j < words.length; j += 1) {
    const token = nth(words, j);
    const word = unquote(token.written);
    if (word === '--') {
      j += 1;
      break;
    }
    const start = j;
    // The value in the rest of the word after `cut` characters, or else the next word.
    const value = (cut: number, next: boolean) =>
      cut < word.length
        ? (token.value?.slice(cut) ?? null)
        : next
          ? (words[(j += 1)]?.value ?? null)
          : null;
    if (word === '-' && arguments_(grammar.short, '-') === 'none') {
      options.push({
        name: '-',
        sign: '-',
        value: null,
        at: start,
        cluster: '',
        next: start + 1,
      });
      continue;
    }
    if (word.startsWith('--')) {
      const name = word.slice(2).replace(/=.*/s, '');
      const option = grammar.long.find((long) => long.name === name);
      const attached = word.includes('=');
      if (option === undefined || (option.arg === 'none' && attached))
        return { kind: 'unknown-option', option: `--${name}`, options };
      const given = attached
        ? (token.value?.slice(name.length + 3) ?? null)
        : value(word.length, option.arg === 'required');
      options.push({
        name: option.alias === undefined ? `--${name}` : `-${option.alias}`,
        sign: '-',
        value: given,
        at: start,
        cluster: '',
        next: j + 1,
      });
      continue;
    }
    if (!startsOption.test(word) || word.length < 2) {
      if (grammar.permute !== true) break;
      operands.push(j);
      continue;
    }
    for (let k = 1; k < word.length; k += 1) {
      const letter = word.charAt(k);
      const arg = arguments_(grammar.short, letter);
      if (arg === undefined)
        return { kind: 'unknown-option', option: `-${letter}`, options };
      const option: Pick<Option, 'name' | 'sign' | 'at' | 'cluster'> = {
        name: `-${letter}`,
        sign: word.startsWith('+') ? '+' : '-',
        at: start,
        cluster: word.slice(1, k),
      };
      if (arg === 'none') {
        options.push({ ...option, value: null, next: start + 1 });
        continue;
      }
      if (
        arg !== 'optional' &&
        k + 1 < word.length &&
        token.value === null &&
        mayBeEmpty(token.masked.slice(k + 1))
      )
        return { kind: 'unknown-option', option: `-${letter}`, options };
      const given =
        arg === 'unless-option' &&
        k + 1 === word.length &&
        startsOption.test(words[j + 1]?.value ?? '-')
          ? null
          : value(k + 1, arg !== 'optional');
      options.push({ ...option, value: given, next: j + 1 });
      break;
    }
  }
  return { kind: 'options', options, operands, at: j };
}
