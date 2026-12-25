import type {
  ArithmExpr,
  Assign,
  Redirect,
  Stmt,
  Word as SyntaxWord,
  WordPart,
} from 'sh-syntax/sync';
import { BinAritOperator, RedirOperator, UnAritOperator } from 'sh-syntax/sync';

import { MASK } from './getopt.ts';
import { nth } from './nth.ts';
import type { OptionState, ShellOptions } from './options.ts';
import type { Script, ScriptSource, Word } from './reached.ts';
import type { Variables } from './variables.ts';

// What a word's value depends on: the folder (null once a `cd` goes where the text does
// not say), the variables assigned so far, the positional parameters, and the shell's
// variant and options (see options.ts), which decide where a `~` expands and whether zsh
// splits and matches an unquoted parameter.
export interface Known {
  readonly cwd: string | null;
  readonly variables: Variables;
  readonly positional: Positional;
  readonly options: ShellOptions;
}

// The positional parameters `$1`, `$2`, …: each one's value (null where the walk does not
// know it), or null where the walk does not know how many there are. A function's call, a
// `.` with words, a nested shell's operands, `set --` and `shift` give them (ADR 0009).
export type Positional = readonly (string | null)[] | null;

// Where a word stands, which decides where a `~` after its start expands: the value of an
// assignment (`x=a:~/b`, `export x=…`), an element of an array assignment (`a=(…)`), a
// word of a command (an argument, a for item, the target of a redirection), or a word
// whose place the walk does not know.
export type WordRole = 'assignment' | 'element' | 'word' | 'any';

// Where a `~` after the start of a word's unquoted literal expands: nowhere; after each
// `:`; after the first `=` of a word shaped as an assignment and each `:` after it; or
// the walk does not know.
type Tildes = 'none' | 'colons' | 'equals' | 'unknown';

// bash 5.3 expands a `~` after each `:` of an assignment's value, but not of an array's
// element, and after the first `=` and each `:` of any other word that starts as an
// assignment (`dd of=~/x`, `a[1]=~/x`, `a+=~/x`: subst.c and general.c assignment(),
// also a for item or a redirection's target), except in POSIX mode (see options.ts). sh
// may be dash, which never does so, or bash, which does once POSIX mode is off: there such
// a word is unknown unless POSIX mode holds. zsh 5.9.1 expands after a `:` of a value and
// of an element, and in any other word under magic_equal_subst, which the walk does not
// follow: there such a word is unknown.
// A subscript the walk does not read (an expansion in it, an `=` in it) is unknown.
// Checked against each shell (see shell-line.test.ts).
const ASSIGNMENT_SHAPE = /^[a-z_]\w*(?:\[[^\]=]*\])?\+?=/i;
const SUBSCRIPTED = /^[a-z_]\w*\[/i;

function tildes(
  word: { readonly parts: readonly WordPart[] },
  known: Known,
  role: WordRole,
): Tildes {
  const { options } = known;
  const { variant } = options;
  if (role === 'any') return 'unknown';
  if (role === 'assignment') return 'colons';
  if (role === 'element') return variant === 'zsh' ? 'colons' : 'none';
  if (variant === 'zsh') return 'unknown';
  // mvdan/sh splits a subscript off the name (`a`, `[1]=~/x`): the shape is read over the
  // word's leading literals, and one that runs past the first is unknown (literalValue
  // reads the first literal's `=`).
  const [first] = word.parts;
  if (first?.type !== 'Lit') return 'none';
  const end = word.parts.findIndex((part) => part.type !== 'Lit');
  const head = word.parts
    .slice(0, end === -1 ? undefined : end)
    .map((part) => (part.type === 'Lit' ? part.value : ''))
    .join('');
  if (!ASSIGNMENT_SHAPE.test(head))
    return SUBSCRIPTED.test(head) ? 'unknown' : 'none';
  if (!ASSIGNMENT_SHAPE.test(first.value)) return 'unknown';
  if (options.posix === true) return 'none';
  return options.posix === false && variant === 'bash' ? 'equals' : 'unknown';
}

// The value of an unquoted literal, `i` its place in its word and `last` whether it ends
// the word, with each `~` the shell expands there replaced by the home folder: at the
// start of the word, and where `tildes` says. The tilde-prefix runs to a `/` (or a `:`
// where a `:` lets a `~` expand); one that holds more than the `~` names another user's
// home (`~user`, `~+`), which the walk does not know, as it does not know a prefix that
// runs on into a quoted or expanded part. A `\` before the `:` or `=` gives no value:
// bash does not expand there, zsh does.
function literalValue(
  raw: string,
  i: number,
  last: boolean,
  tildes: Tildes,
  known: Known,
): string | null {
  if (equalsExpands(raw, i, last, tildes, known.options)) return null;
  const marks: number[] = [];
  for (const { index } of raw.matchAll(/~/g)) {
    if (index === 0) {
      if (i === 0) marks.push(index);
      continue;
    }
    const before = raw[index - 1];
    if (before !== ':' && before !== '=') continue;
    if (tildes === 'unknown') return null;
    const expands =
      before === ':'
        ? tildes !== 'none'
        : tildes === 'equals' && i === 0 && raw.indexOf('=') === index - 1;
    if (!expands) continue;
    if (raw[index - 2] === '\\') return null;
    marks.push(index);
  }
  if (marks.length === 0) return unescape(raw);
  const home = homeFolder(known.variables);
  if (home === null) return null;
  const ends = tildes === 'colons' || tildes === 'equals' ? /[/:]/ : /\//;
  let out = '';
  let from = 0;
  for (const mark of marks) {
    const rest = raw.slice(mark + 1);
    const end = rest.search(ends);
    if (end > 0 || (end === -1 && (rest !== '' || !last))) return null;
    out += unescape(raw.slice(from, mark)) + home;
    from = mark + 1;
  }
  return out + unescape(raw.slice(from));
}

// Whether zsh may expand an `=` of an unquoted literal into the path of the command the
// rest names, a PATH search the walk cannot do, or fail on a name no command has, under
// the option equals, on as zsh starts, which the walk does not follow (zshexpn(1) `=`
// expansion): at the start of a word, and after a `:` or `=` where a `~` there expands
// or may (probed: `print -r -- =ls` prints /run/current-system/sw/bin/ls, `a==ls` and
// `b=x:=ls` hold the path, `print -r -- ==` fails with "= not found"). An `=` alone
// stays as it is.
function equalsExpands(
  raw: string,
  i: number,
  last: boolean,
  tildes: Tildes,
  options: ShellOptions,
): boolean {
  if (options.variant !== 'zsh') return false;
  for (const { index } of raw.matchAll(/=/g)) {
    const named = index + 1 < raw.length || !last;
    if (!named) continue;
    if (index === 0) {
      if (i === 0) return true;
      continue;
    }
    const before = raw[index - 1];
    if (before !== ':' && before !== '=') continue;
    if (tildes === 'unknown' || (before === ':' && tildes === 'colons'))
      return true;
  }
  return false;
}

// The folder `~` names: the HOME variable where every path sets it to a text the walk
// knows (bash 5.3 and zsh 5.9.1 read the variable, as `$HOME` does). With HOME unset,
// bash's `~` is the home of the password file, which the walk does not know.
function homeFolder(variables: Variables): string | null {
  const { set } = variables.get('HOME');
  return set?.paths === 'all' ? set.text : null;
}

// Node offsets (`start`, `end`) count UTF-8 bytes, not string indexes, so a node's text
// is cut from the script's bytes.
export const nodeText = (
  source: Buffer,
  node: { readonly start: number; readonly end: number },
): string => source.subarray(node.start, node.end).toString();

const unescape = (text: string) =>
  text.replaceAll(/\\(.)/gs, (_, ch: string) => (ch === '\n' ? '' : ch));
// Inside "…" a backslash quotes only $ ` " \ and a newline.
const unescapeDouble = (text: string) =>
  text.replaceAll(/\\([$`"\\\n])/g, (_, ch: string) => (ch === '\n' ? '' : ch));
// The escapes bash decodes in $'…'; any other backslash stays as written.
const ANSI_C: Record<string, string> = {
  a: '\x07',
  b: '\b',
  e: '\x1b',
  E: '\x1b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
  '\\': '\\',
  "'": "'",
  '"': '"',
  '?': '?',
};
const ANSI_C_ESCAPE =
  /\\(?:([0-7]{1,3})|x([\dA-Fa-f]{1,2})|u([\dA-Fa-f]{1,4})|U([\dA-Fa-f]{1,8})|c(.)|(.))/gs;
export const unescapeAnsiC = (text: string): string =>
  // An argument is a C string: bash cuts it at a decoded NUL, `$'a\0b'` is `a`.
  nth(
    text
      .replaceAll(
        ANSI_C_ESCAPE,
        (
          escape: string,
          octal?: string,
          hex?: string,
          u4?: string,
          u8?: string,
          control?: string,
          other?: string,
        ) => {
          if (octal !== undefined)
            return String.fromCharCode(Number.parseInt(octal, 8) & 0xff);
          if (hex !== undefined)
            return String.fromCharCode(Number.parseInt(hex, 16));
          const point = u4 ?? u8;
          if (point !== undefined) {
            const code = Number.parseInt(point, 16);
            return code <= 0x10_ff_ff ? String.fromCodePoint(code) : escape;
          }
          // \cX is the control character of X: \c[ is ESC, \c? is DEL.
          if (control !== undefined)
            return control === '?'
              ? '\x7f'
              : String.fromCharCode(control.charCodeAt(0) & 0x1f);
          return ANSI_C[other ?? ''] ?? escape;
        },
      )
      .split('\0'),
    0,
  );

// The parameter a plain expansion names: `$NAME`, `${NAME}`, `$1`, `${10}`, `$#`, `$@`,
// `$*`, with zsh's `=` and `~` flags (`${=NAME}`, `${~NAME}`) and no other operator.
// Null for any other expansion.
function parameterName(source: Buffer, part: WordPart): string | null {
  const name =
    /^\$(?:([a-z_]\w*|[1-9#@*])|\{[=~]*([a-z_]\w*|\d+|[#@*])\})$/i.exec(
      nodeText(source, part),
    );
  return name?.[1] ?? name?.[2] ?? null;
}

// What joins the positional parameters in `"$*"`: the first character of IFS, a space
// where IFS is unset, nothing where it is empty (probed in bash 5.3.9, zsh 5.9.1 and
// dash: `IFS=:; set -- a b; echo "$*"` prints a:b). Null where the walk does not know IFS.
function joiner(known: Known): string | null {
  const ifs = known.variables.value('IFS');
  if (ifs === undefined) return ' ';
  if (ifs === null) return null;
  const first = ifs.codePointAt(0);
  return first === undefined ? '' : String.fromCodePoint(first);
}

// The value of a positional parameter, `$#`, `$*` and `$@` as one text: `$@` has one
// only where there is one parameter, and a parameter past the last is empty. `$0` is the
// shell's name, which the walk does not know.
function positionalValue(key: string, known: Known): string | null {
  const { positional } = known;
  if (positional === null) return null;
  if (key === '#') return String(positional.length);
  if (key === '@') return positional.length === 1 ? nth(positional, 0) : null;
  if (key === '*') {
    const between = joiner(known);
    return between === null || positional.includes(null)
      ? null
      : positional.join(between);
  }
  const at = Number(key);
  if (at === 0) return null;
  return at > positional.length ? '' : nth(positional, at - 1);
}

function paramValue(
  source: Buffer,
  part: WordPart,
  known: Known,
): string | null {
  const key = parameterName(source, part);
  if (key === null) return null;
  if (!/^[a-z_]/i.test(key)) return positionalValue(key, known);
  return known.variables.value(key) ?? null;
}

// A decimal integer as bash's arithmetic reads it: a leading 0 would make it octal.
export const DECIMAL = /^-?(?:0|[1-9]\d*)$/;

// The value of an arithmetic expression of decimal integers and variables that hold one,
// joined by + - * / % and unary + -, in bash's 64-bit integers. Null for any other
// expression (an assignment changes a variable) or a division by zero.
export function arithmValue(
  source: Buffer,
  x: ArithmExpr | null,
  known: Known,
): bigint | null {
  if (x === null) return null;
  if (x.type === 'ParenArithm') return arithmValue(source, x.x, known);
  if (x.type === 'Word') {
    const [part, ...others] = x.parts;
    if (part === undefined || others.length > 0) return null;
    const value =
      part.type === 'ParamExp'
        ? paramValue(source, part, known)
        : part.type === 'Lit' && /^[a-z_]\w*$/i.test(part.value)
          ? (known.variables.value(part.value) ?? null)
          : part.type === 'Lit'
            ? part.value
            : null;
    return value !== null && DECIMAL.test(value)
      ? BigInt.asIntN(64, BigInt(value))
      : null;
  }
  if (x.type === 'UnaryArithm') {
    const value = arithmValue(source, x.x, known);
    if (value === null || x.post) return null;
    if (x.op === UnAritOperator.Plus) return value;
    return x.op === UnAritOperator.Minus ? BigInt.asIntN(64, -value) : null;
  }
  if (x.type !== 'BinaryArithm') return null;
  const left = arithmValue(source, x.x, known);
  const right = arithmValue(source, x.y, known);
  if (left === null || right === null) return null;
  const divides = x.op === BinAritOperator.Quo || x.op === BinAritOperator.Rem;
  if (divides && right === 0n) return null;
  const value =
    x.op === BinAritOperator.Add
      ? left + right
      : x.op === BinAritOperator.Sub
        ? left - right
        : x.op === BinAritOperator.Mul
          ? left * right
          : x.op === BinAritOperator.Quo
            ? left / right
            : x.op === BinAritOperator.Rem
              ? left % right
              : null;
  return value === null ? null : BigInt.asIntN(64, value);
}

// The value of one part of a word: `i` is its place in the word and `last` whether it
// ends it, where a `~` expands as `tildes` says (see literalValue). Null for an expansion
// the walk cannot resolve.
function partValue(
  source: Buffer,
  part: WordPart,
  i: number,
  last: boolean,
  known: Known,
  tildes: Tildes | 'quoted',
): string | null {
  if (part.type === 'Lit')
    return tildes === 'quoted'
      ? unescapeDouble(part.value)
      : literalValue(part.value, i, last, tildes, known);
  if (part.type === 'SglQuoted')
    return part.dollar ? unescapeAnsiC(part.value) : part.value;
  if (part.type === 'DblQuoted') return quotedValue(source, part, known);
  if (part.type === 'ParamExp') return paramValue(source, part, known);
  if (part.type === 'ArithmExp' && !part.unsigned)
    return arithmValue(source, part.x, known)?.toString() ?? null;
  return null;
}

// The value of a word standing as `role` says, or null when an expansion the walk
// cannot resolve sits in it.
export function wordValue(
  source: Buffer,
  word: { readonly parts: readonly WordPart[] },
  known: Known,
  role: WordRole,
): string | null {
  return partsValue(source, word, known, tildes(word, known, role));
}

// The value of the parts inside "…", where no `~` expands.
const quotedValue = (
  source: Buffer,
  word: { readonly parts: readonly WordPart[] },
  known: Known,
): string | null => partsValue(source, word, known, 'quoted');

function partsValue(
  source: Buffer,
  word: { readonly parts: readonly WordPart[] },
  known: Known,
  tildes: Tildes | 'quoted',
): string | null {
  let out = '';
  for (const [i, part] of word.parts.entries()) {
    const last = i === word.parts.length - 1;
    const value = partValue(source, part, i, last, known, tildes);
    if (value === null) return null;
    out += value;
  }
  return out;
}

// An unquoted `*`, `?`, `[…]`, or the start of an extglob, `@(`, `+(` or `!(`: a pattern that
// the files of the machine resolve. The walk does not follow bash's option extglob, so a value
// that holds an extglob is a pattern whether the option is on or not (probed: `shopt -s
// extglob; x='+(r)m'; printf '<%s>' $x` prints the files rm and rrm).
const PATTERN = /[*?]|\[.*\]|[@+!]\(/s;

// A value that zsh may expand where it is eligible for filename expansion and generation (under
// glob_subst or with `${~NAME}`): a pattern is a text with one of `*`, `(`, `|`, `<`, `[` and `?`,
// and of `^` and `#` under extended_glob, which the walk does not follow (zshexpn(1) FILENAME
// GENERATION); a `~` or `=` at the start names a folder or a program (FILENAME EXPANSION).
// Probed in zsh 5.9.1: with x='(a|b)', `${~x}` prints the files a and b.
const ZSH_EXPANDS = /[*(|<[?^#]|^[~=]/;

// An unquoted literal as pattern matching reads it, with a `_` for each character a `\`
// quotes.
const unquotedLiteral = (value: string): string =>
  value.replaceAll(/\\./gs, '_');

// Whether brace expansion makes several words of a text: a `,` or a `..` between a `{` and
// a `}`, outside any other pair of braces between them (bash's braces.c brace_gobbler; probed
// in bash 5.3.9: `{A{B},rm}` and `{a},b}` make two words, `{{.A}},{{.B}}` makes one). A
// `..` counts where bash finds no sequence too (`{a..}`).
function expandsBraces(text: string): boolean {
  for (const { index } of text.matchAll(/\{/g)) {
    let depth = 0;
    let separated = false;
    for (const [mark] of text.slice(index + 1).matchAll(/[{},]|\.\./g))
      if (mark === '{') depth += 1;
      else if (depth > 0) depth -= mark === '}' ? 1 : 0;
      else if (mark !== '}') separated = true;
      else if (separated) return true;
  }
  return false;
}

// The IFS bash and sh start with, whatever the environment holds.
export const DEFAULT_IFS = ' \t\n';
const IFS_WHITESPACE = new Set(DEFAULT_IFS);

// The pieces of a value between its IFS delimiters, each with whether the delimiter before
// it holds an IFS character that is not whitespace: such a delimiter ends a field even an
// empty one (IFS=, splits `,b` into an empty field and `b`). An empty IFS splits nothing.
function splitOnIfs(
  value: string,
  ifs: string,
): { readonly piece: string; readonly hard: boolean }[] {
  const escaped = (chars: string[]) => chars.map((ch) => RegExp.escape(ch));
  const chars = [...new Set(ifs)];
  const white = escaped(chars.filter((ch) => IFS_WHITESPACE.has(ch))).join('');
  const hard = escaped(chars.filter((ch) => !IFS_WHITESPACE.has(ch))).join('');
  const delimiters = [
    ...(hard === ''
      ? []
      : [white === '' ? `[${hard}]` : `[${white}]*[${hard}][${white}]*`]),
    ...(white === '' ? [] : [`[${white}]+`]),
  ];
  if (delimiters.length === 0) return [{ piece: value, hard: false }];
  const pieces = [];
  let from = 0;
  let hardBefore = false;
  for (const match of value.matchAll(new RegExp(delimiters.join('|'), 'gu'))) {
    pieces.push({ piece: value.slice(from, match.index), hard: hardBefore });
    from = match.index + match[0].length;
    hardBefore = /[^ \t\n]/.test(match[0]);
  }
  pieces.push({ piece: value.slice(from), hard: hardBefore });
  return pieces;
}

// The IFS that splits an unquoted expansion: the default one, space, tab and newline,
// until the line sets it. Null where the walk does not know it, and for any IFS the line
// sets in zsh, which the walk has not probed.
function separators(known: Known): string | null {
  const set = known.variables.value('IFS');
  if (set === undefined) return DEFAULT_IFS;
  return known.options.variant === 'zsh' && set !== DEFAULT_IFS ? null : set;
}

// Whether an expansion inside "…" may make more than one field: an array's or the
// positional parameters' `@` other than a plain `"$@"` (`"${a[@]}"`, `"${@:2}"`), a nameref
// that may name one (`declare -n r='a[@]'; "$r"`, `"${x:-$r}"`), an indirect expansion, whose
// variable may name one (`r='a[@]'; "${!r}"`), or a zsh flag (`"${(f)x}"`, `"${=x}"`). The
// last parameter `"${!#}"`, the names `"${!p*}"`, the keys `"${!a[*]}"`, a length `"${#r}"` and
// a `"${!r}"` whose r surely names a plain variable are one field.
function quotedMany(
  source: Buffer,
  part: WordPart,
  { variables }: Known,
): boolean {
  if (part.type !== 'ParamExp') return false;
  const text = nodeText(source, part);
  const indirect = /^\$\{!([a-z_]\w*)\}$/i.exec(text)?.[1];
  if (indirect !== undefined) {
    const { set, nameref } = variables.get(indirect);
    const names =
      set?.paths === 'all' && nameref === undefined ? set.text : null;
    if (names !== null && /^[a-z_]\w*$/i.test(names))
      return variables.target(names) === null;
  }
  return (
    part.flags !== null ||
    part.split === 1 ||
    /@|\$\{!(?!#\}|\w+(?:\*|\[\*\])\})/.test(text) ||
    (!part.length &&
      text
        .matchAll(/[a-z_]\w*/gi)
        .some(([name]) => variables.target(name) === null))
  );
}

// Whether a part of a word is a plain `$@`.
const isEachParameter = (source: Buffer, part: WordPart): boolean =>
  part.type === 'ParamExp' && parameterName(source, part) === '@';

const holdsEachParameter = (source: Buffer, part: WordPart): boolean =>
  part.type === 'DblQuoted' &&
  part.parts.some((inner) => isEachParameter(source, inner));

// Whether bash splits an expansion inside the "…" of a `"$@"`, where it splits no text but the
// number of an arithmetic expansion or a length, and `$?`, `$#`, `$$`, `$!` and `$-` (probed in
// bash 5.3.9: `IFS=2; set -- a; printf '<%s>' "$((121))$@"` prints <1><1a>).
const splitsInQuotes = (source: Buffer, part: WordPart): boolean =>
  part.type === 'ArithmExp' ||
  (part.type === 'ParamExp' &&
    /^\$(?:[?#$!-]|\{(?:[?#$-]|![:}]))/.test(nodeText(source, part)));

// The expansions whose value the shell splits where they stand unquoted.
const SPLIT: ReadonlySet<WordPart['type']> = new Set([
  'ArithmExp',
  'CmdSubst',
  'ParamExp',
]);

// Whether bash splits a word on IFS: an expansion of SPLIT stands in it unquoted, or a `"$@"`.
// Then it splits the path of a process substitution in the word, and a `~` that names no home at
// its start, too, but no other text of the word (probed in bash 5.3.9: `IFS='~/'; set -- a;
// printf '<%s>' ~"$@" <(:)"$@"` prints <><a><><dev><fd><63a>).
const isSplit = (
  source: Buffer,
  word: { readonly parts: readonly WordPart[] },
): boolean =>
  word.parts.some(
    (part) => SPLIT.has(part.type) || holdsEachParameter(source, part),
  );

// The variables bash sets to a number and lets nothing change or unset (bash(1) Shell
// Variables).
const READONLY_NUMBERS: ReadonlySet<string> = new Set(['EUID', 'PPID', 'UID']);

// Whether an unquoted expansion of `word` makes exactly one word whatever its value, under the
// `ifs` that splits it: a process substitution, which gives a path that holds no blank, and
// which the shell does not split ("word splitting" is of "parameter expansion, command
// substitution, and arithmetic expansion", bash(1)) unless something else in the word makes it
// split (see isSplit); and a number, which is never empty and which only a digit of IFS splits,
// or its `-` too where arithmetic gives it: `$?`, `$$`, `$#`, `${#x}`, bash's UID, EUID and
// PPID, and `$((…))`.
function isOneWord(
  source: Buffer,
  word: { readonly parts: readonly WordPart[] },
  part: WordPart,
  { options }: Known,
  ifs: string | null,
): boolean {
  if (part.type === 'ProcSubst')
    return ifs === DEFAULT_IFS || ifs === '' || !isSplit(source, word);
  if (ifs === null) return false;
  if (part.type === 'ArithmExp') return !part.unsigned && !/[-\d]/.test(ifs);
  return (
    part.type === 'ParamExp' &&
    !/\d/.test(ifs) &&
    (part.length ||
      /^\$(?:[?$#]|\{[?$#]\})$/.test(nodeText(source, part)) ||
      (options.variant === 'bash' &&
        READONLY_NUMBERS.has(parameterName(source, part) ?? '')))
  );
}

// Whether zsh applies an expansion's splitting or matching: the option decides unless the
// word's `${=NAME}` or `${~NAME}` flag (0 where it has none) says so.
const zshSetting = (flag: number, option: OptionState): OptionState =>
  flag === 0 ? option : flag === 1;

// The fields a shell makes of a word of a command (POSIX XCU 2.6.5 and 2.6.6), each with
// its value, or null where the walk does not know the value of a field it knows is there
// (`"$x"` is one field). An unquoted expansion splits on IFS, and where a field it gives
// holds a pattern, the shell matches it against the files, which the walk never reads (ADR
// 0004), so the fields are not known; `"$@"` makes one field of each positional parameter,
// joined to the text around it, and none where there is none; a word with no quoted part
// that expands to nothing makes no field. Where there is no parameter and the other text in
// the quotes of a `$@` is or may be empty, the shell may make a field or none (POSIX XCU
// 2.5.2). A pattern is one over the whole unquoted text of a field, what the word writes and
// what its expansions give (`x='[ab'; $x]`); a pattern or a brace expansion written in the word
// stays as written (see wordFields). zsh splits an unquoted parameter only under
// sh_word_split or with `${=NAME}`, and matches its fields only under glob_subst or with
// `${~NAME}` (zshexpn(1); probed: `P='a b'; printf '<%s>' $P ${=P}` prints <a b><a><b>).
// An unquoted `$@` or `$*` makes each parameter its own fields, and bash splits the parameters
// joined with the first character of IFS: an empty one, or a separator at an end of one, may
// make an empty field under an IFS the line sets (`set -- '' a; IFS=:; printf '<%s>' $*` prints
// <><a>), so the fields are not known there. Null where the walk does
// not know how many fields the word makes: an unquoted expansion it cannot resolve but one
// that is always one word (see isOneWord), a command substitution, an IFS it does not know,
// a pattern in a field, or positional parameters it does not know. An empty parameter in an
// unquoted `$@` makes no field, as an empty value does (probed in bash, dash and zsh:
// `set -- a '' b; printf '<%s>' x$@y` prints <xa><by>).
export function argumentFields(
  source: Buffer,
  word: { readonly parts: readonly WordPart[] },
  known: Known,
  role: WordRole,
): readonly (string | null)[] | null {
  const { options, positional } = known;
  const tilde = tildes(word, known, role);
  const ifs = separators(known);
  const fields: (string | null)[] = [];
  let field: string | null = '';
  let open = false;
  // The text of the field that a pattern may stand in: `_` stands for quoted text, for text
  // the shell does not match, for a pattern that the word writes, and for a value the walk
  // does not know and that holds no pattern of its own.
  let unquoted = '';
  let matched = false;
  const add = (value: string | null, text: string) => {
    field = field === null || value === null ? null : field + value;
    unquoted += text;
  };
  const end = () => {
    fields.push(field);
    matched ||= PATTERN.test(unquoted);
    field = '';
    unquoted = '';
    open = false;
  };
  for (const [i, part] of word.parts.entries()) {
    const last = i === word.parts.length - 1;
    if (part.type === 'DblQuoted') {
      if (
        (ifs === null || /[-\w]/.test(ifs)) &&
        holdsEachParameter(source, part) &&
        part.parts.some((inner) => splitsInQuotes(source, inner))
      )
        return null;
      if (positional?.length === 0 && holdsEachParameter(source, part)) {
        const others = part.parts.filter(
          (inner) => !isEachParameter(source, inner),
        );
        if (others.length === 0) continue;
        if (others.some((inner) => quotedMany(source, inner, known)))
          return null;
        const values = others.map((inner) =>
          partValue(source, inner, i, last, known, 'quoted'),
        );
        if (values.every((value) => value === null || value === ''))
          return null;
        for (const value of values) add(value, '_');
        open = true;
        continue;
      }
      open = true;
      for (const inner of part.parts) {
        if (isEachParameter(source, inner)) {
          if (positional === null) return null;
          for (const [k, value] of positional.entries()) {
            if (k > 0) end();
            add(value, '_');
            open = true;
          }
          continue;
        }
        if (quotedMany(source, inner, known)) return null;
        add(partValue(source, inner, i, last, known, 'quoted'), '_');
      }
      continue;
    }
    if (part.type === 'Lit' || part.type === 'SglQuoted') {
      const value = partValue(source, part, i, last, known, tilde);
      if (
        value === null &&
        i === 0 &&
        nodeText(source, part).startsWith('~') &&
        (ifs === null || ifs.includes('~')) &&
        isSplit(source, word)
      )
        return null;
      add(
        value,
        part.type === 'Lit'
          ? unquotedLiteral(part.value).split(PATTERN).join('_')
          : '_',
      );
      open = true;
      continue;
    }
    if (
      isOneWord(source, word, part, known, ifs) &&
      partValue(source, part, i, last, known, tilde) === null
    ) {
      add(null, '_');
      open = true;
      continue;
    }
    if (
      part.type !== 'ParamExp' &&
      !(part.type === 'ArithmExp' && !part.unsigned)
    )
      return null;
    const name = part.type === 'ParamExp' ? parameterName(source, part) : null;
    const values =
      name === '@' || name === '*'
        ? positional
        : [partValue(source, part, i, last, known, tilde)];
    if (values === null) return null;
    // An empty text is in every IFS, so this holds for an empty parameter too.
    if (
      values.length > 1 &&
      ifs !== DEFAULT_IFS &&
      ifs !== null &&
      ifs !== '' &&
      values.some(
        (value) =>
          value !== null &&
          (ifs.includes(value.slice(0, 1)) || ifs.includes(value.slice(-1))),
      )
    )
      return null;
    let splits: OptionState = true;
    let globs: OptionState = true;
    if (options.variant === 'zsh' && part.type === 'ParamExp') {
      splits = zshSetting(part.split, options.shWordSplit);
      globs = zshSetting(part.globSubst, options.globSubst);
    }
    for (const [k, value] of values.entries()) {
      if (value === null) return null;
      if (k > 0 && open) end();
      let pieces = [{ piece: value, hard: false }];
      if (splits !== false) {
        if (ifs === null) return null;
        const split = splitOnIfs(value, ifs);
        if (splits === null && split.length > 1) return null;
        if (splits === true) pieces = split;
      }
      for (const [j, { piece, hard }] of pieces.entries()) {
        if (j > 0 && (open || hard)) end();
        add(piece, globs === false ? '_' : piece);
        if (options.variant === 'zsh' && globs !== false)
          matched ||= ZSH_EXPANDS.test(piece);
        if (piece !== '') open = true;
      }
    }
  }
  if (open) end();
  return matched ? null : fields;
}

// The fields of a word as argumentFields makes them, where the walk knows each one; null
// where it does not, and for a pattern or a brace expansion written in the word, which
// the files and bash's brace expansion would make into other words.
export const wordFields = (
  source: Buffer,
  word: { readonly parts: readonly WordPart[] },
  known: Known,
  role: WordRole,
): readonly string[] | null =>
  knownFields(word, argumentFields(source, word, known, role));

// The same for a word whose fields are read already.
export function knownFields(
  word: { readonly parts: readonly WordPart[] },
  fields: readonly (string | null)[] | null,
): readonly string[] | null {
  if (holdsPattern(word)) return null;
  return fields?.every((value): value is string => value !== null)
    ? fields
    : null;
}

// Whether a pattern or a brace expansion is written in a word.
export function holdsPattern(word: {
  readonly parts: readonly WordPart[];
}): boolean {
  const unquoted = word.parts
    .map((part) => (part.type === 'Lit' ? unquotedLiteral(part.value) : '_'))
    .join('');
  return expandsBraces(unquoted) || PATTERN.test(unquoted);
}

// The positional parameters that a call's words give its body: the fields of each word
// (see argumentFields), or null where the walk does not know how many one makes, as for a
// pattern or a brace expansion written in it.
export function positionalFrom(
  words: readonly {
    readonly node: SyntaxWord;
    readonly fields: readonly (string | null)[] | null;
  }[],
): Positional {
  const all: (string | null)[] = [];
  for (const { node, fields } of words) {
    if (holdsPattern(node) || fields === null) return null;
    all.push(...fields);
  }
  return all;
}

// The text of a word after quote removal as far as its own literals give it: a `0` stands for
// an expansion that is never empty (see isOneWord) and a MASK for any other, so no reader takes
// text inside an expansion for text of the word (`"${x//\}/b}"`, `"${x#*=}"`).
export function maskedText(
  source: Buffer,
  word: SyntaxWord,
  known: Known,
): string {
  const masked = (part: WordPart, quoted: boolean): string => {
    if (part.type === 'Lit')
      return quoted ? unescapeDouble(part.value) : unescape(part.value);
    if (part.type === 'SglQuoted')
      return part.dollar ? unescapeAnsiC(part.value) : part.value;
    if (part.type === 'DblQuoted')
      return part.parts.map((inner) => masked(inner, true)).join('');
    return isOneWord(source, word, part, known, '') ? '0' : MASK;
  };
  return word.parts.map((part) => masked(part, false)).join('');
}

// The text after quote removal with expansions kept as written: a Word's `text`.
export function scriptText(source: Buffer, word: SyntaxWord): string {
  return word.parts
    .map((part) => {
      if (part.type === 'Lit') return unescape(part.value);
      if (part.type === 'SglQuoted')
        return part.dollar ? unescapeAnsiC(part.value) : part.value;
      if (part.type === 'DblQuoted')
        return unescapeDouble(nodeText(source, part).slice(1, -1));
      return nodeText(source, part);
    })
    .join('');
}

// The Words of one word of a command, after field splitting and `"$@"` (see
// argumentFields): each field is a Word with the node and text of the word it came from.
// A word whose fields the walk does not know is one unknown Word.
export const commandWords = (
  source: Buffer,
  node: SyntaxWord,
  fields: readonly (string | null)[] | null,
): Word[] => (fields ?? [null]).map((value) => valueWord(source, node, value));

export const toWord = (
  source: Buffer,
  node: SyntaxWord,
  known: Known,
  role: WordRole,
): Word => valueWord(source, node, wordValue(source, node, known, role));

// The Word of a node whose value is read already, null where the walk does not know it.
export function valueWord(
  source: Buffer,
  node: SyntaxWord,
  value: string | null,
): Word {
  const text = scriptText(source, node);
  return value === null
    ? { kind: 'unknown', text, node }
    : { kind: 'known', value, text, node };
}

// `NAME=` has no value node in mvdan/sh's tree: its value is the empty word at the end of
// the assignment.
export function assignedWord(
  source: Buffer,
  assign: Assign,
  known: Known,
): Word {
  if (assign.value) return toWord(source, assign.value, known, 'assignment');
  return {
    kind: 'known',
    value: '',
    text: '',
    node: { type: 'Word', start: assign.end, end: assign.end, parts: [] },
  };
}

// The script a heredoc holds, as written. The heredoc word's `end` reaches past the closing
// delimiter line, so a literal part gives its value and not a cut of the source.
function heredocBody(source: Buffer, word: SyntaxWord): string {
  return word.parts
    .map((part) => (part.type === 'Lit' ? part.value : nodeText(source, part)))
    .join('');
}

// The text the heredoc or here-string on `stmt` feeds to its stdin, or null when none
// does: the last redirection of fd 0 is the one bash feeds.
export function stdinText(source: Buffer, stmt: Stmt): string | null {
  const redirect = stmt.redirs.findLast(
    (redirect) =>
      (redirect.n === null || redirect.n.value === '0') &&
      (STDIN_TEXT.has(redirect.op) || STDIN_FROM_FILE.has(redirect.op)),
  );
  if (redirect?.hdoc) return heredocBody(source, redirect.hdoc);
  if (redirect?.op === RedirOperator.WordHdoc && redirect.word)
    return scriptText(source, redirect.word);
  return null;
}

// Inside an unquoted heredoc a backslash quotes only $ ` \ and a newline.
const unescapeHeredoc = (text: string) =>
  text.replaceAll(/\\([$`\\\n])/g, (_, ch: string) => (ch === '\n' ? '' : ch));

// A heredoc whose delimiter is quoted in any way (`'EOF'`, `"EOF"`, `\EOF`) is literal.
const literalHeredoc = (delimiter: SyntaxWord | null) =>
  delimiter?.parts.some(
    (part) => part.type !== 'Lit' || part.value.includes('\\'),
  ) ?? false;

// What a redirection of a statement's stdin feeds it: nothing, a text that this shell fills
// in (a heredoc, whose expansions it fills unless its delimiter is quoted, or a
// here-string, or /dev/null, which feeds an empty text), or a text the walk cannot know (an
// expansion it cannot resolve, any other file with `<`, a file descriptor with `<&`). The
// last redirection of stdin wins.
export type Fed =
  { readonly kind: 'none' } | FedText | { readonly kind: 'unknown' };
/** A text fed to a shell, and where it comes from. */
export interface FedText {
  readonly kind: 'text';
  readonly text: string;
  readonly source: ScriptSource;
}

const UNKNOWN: Fed = { kind: 'unknown' };
const STDIN_FROM_FILE = new Set<number>([
  RedirOperator.RdrIn,
  RedirOperator.RdrInOut,
  RedirOperator.DplIn,
]);
const STDIN_TEXT = new Set<number>([
  RedirOperator.Hdoc,
  RedirOperator.DashHdoc,
  RedirOperator.WordHdoc,
]);

export function stdinFed(
  source: Buffer,
  script: Script,
  stmt: Stmt,
  known: Known,
): Fed {
  let fed: Fed = { kind: 'none' };
  for (const redirect of stmt.redirs) {
    if (redirect.n !== null && redirect.n.value !== '0') continue;
    if (
      (redirect.op === RedirOperator.Hdoc ||
        redirect.op === RedirOperator.DashHdoc) &&
      redirect.hdoc
    ) {
      if (literalHeredoc(redirect.word)) {
        fed = {
          kind: 'text',
          text: heredocBody(source, redirect.hdoc),
          source: { kind: 'heredoc', in: script },
        };
        continue;
      }
      const values = redirect.hdoc.parts.map((part) =>
        part.type === 'Lit'
          ? unescapeHeredoc(part.value)
          : part.type === 'ParamExp'
            ? paramValue(source, part, known)
            : part.type === 'ArithmExp' && !part.unsigned
              ? (arithmValue(source, part.x, known)?.toString() ?? null)
              : null,
      );
      fed = values.every((value) => value !== null)
        ? {
            kind: 'text',
            text: values.join(''),
            source: { kind: 'heredoc', in: script },
          }
        : UNKNOWN;
    } else if (redirect.op === RedirOperator.WordHdoc && redirect.word) {
      const value = wordValue(source, redirect.word, known, 'word');
      fed =
        value === null
          ? UNKNOWN
          : {
              kind: 'text',
              text: `${value}\n`,
              source: { kind: 'here-string', in: script },
            };
    } else if (redirect.op === RedirOperator.DplIn)
      fed =
        redirect.word !== null && nodeText(source, redirect.word) === '-'
          ? { kind: 'none' }
          : UNKNOWN;
    else if (STDIN_FROM_FILE.has(redirect.op))
      // /dev/null reads as empty on every machine; any other file is the machine's.
      fed =
        redirect.word !== null &&
        wordValue(source, redirect.word, known, 'word') === '/dev/null'
          ? {
              kind: 'text',
              text: '',
              source: { kind: 'file', path: '/dev/null' },
            }
          : UNKNOWN;
  }
  return fed;
}

const STDOUT_TO_FILE = new Set<number>([
  RedirOperator.RdrOut,
  RedirOperator.AppOut,
  RedirOperator.RdrClob,
  RedirOperator.AppClob,
]);
const ALL_TO_FILE = new Set<number>([
  RedirOperator.RdrAll,
  RedirOperator.RdrAllClob,
  RedirOperator.AppAll,
  RedirOperator.AppAllClob,
]);

export function stdoutToFile(source: Buffer, redirect: Redirect): boolean {
  if (ALL_TO_FILE.has(redirect.op)) return true;
  const fd = redirect.n?.value ?? '';
  if (fd !== '' && fd !== '1') return false;
  if (STDOUT_TO_FILE.has(redirect.op)) return true;
  // `>&name` sends stdout and stderr to a file; `>&2` and `>&-` do not.
  return (
    redirect.op === RedirOperator.DplOut &&
    redirect.word !== null &&
    !/^(?:\d+|-)$/.test(nodeText(source, redirect.word))
  );
}
