// The option grammar of a program as getopt_long reads it: `short` is its optstring
// without the leading `+`, a letter followed by `:` takes a value in the rest of its word
// or the next word and by `::` only in the rest of its word; a `-` letter makes the word
// `-` an option (BSD getopt). `long` are the entries of its `struct option` array, each
// with the letter it stands for. `permute` says options are read after a word that is no
// option too, as glibc's getopt does unless the optstring starts with `+`;
// `owners-differ` says one owner's getopt permutes and another's does not, so a word that
// looks like an option after an operand may be either.
export type Argument = 'none' | 'required' | 'optional';

export interface LongOption {
  readonly name: string;
  readonly arg: Argument;
  readonly alias?: string;
}

export interface Grammar {
  readonly short: string;
  readonly long: readonly LongOption[];
  readonly permute: boolean | 'owners-differ';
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

// A word as the reader sees it: as written with its quotes taken off, and its value, null
// when the walk does not know it.
export interface Token {
  readonly written: string;
  readonly value: string | null;
}

// An option read: its name (the letter a long option stands for, when it has one), its
// value, the index of its word, the letters before it in that word, and the index of the
// word after it and its value.
export interface Option {
  readonly name: string;
  readonly value: string | null;
  readonly at: number;
  readonly cluster: string;
  readonly next: number;
}

// What the options leave: the options in order, the words that are no option (only
// those before `at` when the grammar permutes), and the index after the options and a
// `--` that ends them; or an option the grammar does not have.
export type Read =
  | {
      readonly kind: 'options';
      readonly options: readonly Option[];
      readonly operands: readonly number[];
      readonly at: number;
    }
  | { readonly kind: 'unknown-option'; readonly option: string };

// A word with the quotes around all of it taken off.
export const unquote = (word: string): string =>
  word.replace(/^(['"])(.*)\1$/s, '$2');

const arguments_ = (short: string, letter: string): Argument | undefined => {
  const at = short.indexOf(letter);
  if (at === -1 || letter === ':') return undefined;
  if (short[at + 1] !== ':') return 'none';
  return short[at + 2] === ':' ? 'optional' : 'required';
};

// The options of `words` from `from` on, as getopt_long reads them with `grammar`, up to
// the first word that is no option (or past every such word when it permutes), or past
// `--`. A long option is read only by its full name: the abbreviations getopt_long takes
// are options the walk does not know.
export function readOptions(
  grammar: Grammar,
  words: readonly Token[],
  from: number,
): Read {
  const options: Option[] = [];
  const operands: number[] = [];
  let j = from;
  for (; j < words.length; j += 1) {
    const word = unquote(words[j]!.written);
    if (word === '--') {
      j += 1;
      break;
    }
    const start = j;
    // The value in the rest of the word after `cut` characters, or else the next word.
    const value = (cut: number, next: boolean) =>
      cut < word.length
        ? (words[start]!.value?.slice(cut) ?? null)
        : next
          ? (words[(j += 1)]?.value ?? null)
          : null;
    if (word === '-' && arguments_(grammar.short, '-') === 'none') {
      options.push({
        name: '-',
        value: null,
        at: start,
        cluster: '',
        next: start + 1,
      });
      continue;
    }
    if (word.startsWith('--')) {
      const name = word.slice(2).split('=')[0]!;
      const option = grammar.long.find((long) => long.name === name);
      const attached = word.includes('=');
      if (option === undefined || (option.arg === 'none' && attached))
        return { kind: 'unknown-option', option: `--${name}` };
      const given =
        option.arg === 'none'
          ? null
          : value(
              attached ? name.length + 3 : word.length,
              option.arg === 'required',
            );
      options.push({
        name: option.alias === undefined ? `--${name}` : `-${option.alias}`,
        value: given,
        at: start,
        cluster: '',
        next: j + 1,
      });
      continue;
    }
    if (!/^-./.test(word)) {
      if (grammar.permute !== true) break;
      operands.push(j);
      continue;
    }
    for (let k = 1; k < word.length; k += 1) {
      const letter = word[k]!;
      const arg = arguments_(grammar.short, letter);
      if (arg === undefined)
        return { kind: 'unknown-option', option: `-${letter}` };
      const option = {
        name: `-${letter}`,
        at: start,
        cluster: word.slice(1, k),
      };
      if (arg === 'none') {
        options.push({ ...option, value: null, next: start + 1 });
        continue;
      }
      const given = value(k + 1, arg === 'required');
      options.push({ ...option, value: given, next: j + 1 });
      break;
    }
  }
  return { kind: 'options', options, operands, at: j };
}
