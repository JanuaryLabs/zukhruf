import type {
  ArithmExpr,
  Assign,
  Redirect,
  Stmt,
  Word as SyntaxWord,
  WordPart,
} from 'sh-syntax/sync';
import { BinAritOperator, RedirOperator, UnAritOperator } from 'sh-syntax/sync';

import type { Word } from './reached.ts';

// What a word's value depends on: the folder (null once a `cd` goes where the text does
// not say), the home folder (null when the host does not know it) and the variables
// assigned so far (null for a value not known).
export interface Known {
  readonly cwd: string | null;
  readonly home: string | null;
  readonly vars: ReadonlyMap<string, string | null>;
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
    // An argument is a C string: bash cuts it at a decoded NUL, `$'a\0b'` is `a`.
    .split('\0')[0]!;

function paramValue(
  source: Buffer,
  part: WordPart,
  known: Known,
): string | null {
  const name = /^\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})$/.exec(
    nodeText(source, part),
  );
  const key = name?.[1] ?? name?.[2];
  if (key === undefined) return null;
  if (known.vars.has(key)) return known.vars.get(key) ?? null;
  if (key === 'HOME') return known.home;
  if (key === 'PWD') return known.cwd;
  return null;
}

// A decimal integer as bash's arithmetic reads it: a leading 0 would make it octal.
const DECIMAL = /^-?(?:0|[1-9]\d*)$/;

// The value of an arithmetic expression of decimal integers and variables that hold one,
// joined by + - * / % and unary + -, in bash's 64-bit integers. Null for any other
// expression (an assignment changes a variable) or a division by zero.
function arithmValue(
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
        : part.type === 'Lit' && /^[A-Za-z_]\w*$/.test(part.value)
          ? (known.vars.get(part.value) ?? null)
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

// The value of one part of a word: `i` is its place in the word, where `~` at the start
// is the home folder. Null for an expansion the walk cannot resolve.
function partValue(
  source: Buffer,
  part: WordPart,
  i: number,
  known: Known,
  quoted: boolean,
): string | null {
  if (part.type === 'Lit') {
    const value = quoted ? unescapeDouble(part.value) : unescape(part.value);
    if (quoted || i !== 0 || !value.startsWith('~')) return value;
    if (value === '~' || value.startsWith('~/'))
      return known.home === null ? null : known.home + value.slice(1);
    // `~user` is another user's home, which the walk does not know.
    return null;
  }
  if (part.type === 'SglQuoted')
    return part.dollar ? unescapeAnsiC(part.value) : part.value;
  if (part.type === 'DblQuoted') return wordValue(source, part, known, true);
  if (part.type === 'ParamExp') return paramValue(source, part, known);
  if (part.type === 'ArithmExp' && !part.unsigned)
    return arithmValue(source, part.x, known)?.toString() ?? null;
  return null;
}

// The value of a word, or null when an expansion the walk cannot resolve sits in it.
export function wordValue(
  source: Buffer,
  word: { readonly parts: readonly WordPart[] },
  known: Known,
  quoted = false,
): string | null {
  let out = '';
  for (const [i, part] of word.parts.entries()) {
    const value = partValue(source, part, i, known, quoted);
    if (value === null) return null;
    out += value;
  }
  return out;
}

// An unquoted `*`, `?` or `[…]`: a pattern that the files of the machine resolve.
const PATTERN = /[*?]|\[.*\]/s;
// A `{a,b}` or `{1..3}` that bash's brace expansion makes into several words.
const BRACES = /\{[^{}]*(?:,|\.\.)[^{}]*\}/;

// The fields bash makes of an unquoted word: each unquoted expansion splits on the default
// IFS (space, tab and newline), and a word with no quoted part that expands to nothing
// makes no field. Null when the walk cannot know them: an expansion it cannot resolve, an
// IFS that the line sets, a brace expansion, or a pattern that the files would resolve
// (the package never reads the machine, ADR 0004).
export function wordFields(
  source: Buffer,
  word: { readonly parts: readonly WordPart[] },
  known: Known,
): readonly string[] | null {
  const unquoted = word.parts
    .map((part) =>
      part.type === 'Lit' ? part.value.replaceAll(/\\./gs, '_') : '_',
    )
    .join('');
  if (BRACES.test(unquoted) || PATTERN.test(unquoted)) return null;
  const fields: string[] = [];
  let field = '';
  let open = false;
  for (const [i, part] of word.parts.entries()) {
    if (part.type !== 'ParamExp') {
      // An unquoted $(( )) splits too, on an IFS the line sets.
      if (part.type === 'ArithmExp' && known.vars.has('IFS')) return null;
      const value = partValue(source, part, i, known, false);
      if (value === null) return null;
      field += value;
      open = true;
      continue;
    }
    const value = paramValue(source, part, known);
    if (value === null || known.vars.has('IFS') || PATTERN.test(value))
      return null;
    for (const [k, piece] of value.split(/[ \t\n]+/).entries()) {
      if (k > 0 && open) {
        fields.push(field);
        field = '';
        open = false;
      }
      field += piece;
      if (piece !== '') open = true;
    }
  }
  if (open) fields.push(field);
  return fields;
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

export function toWord(source: Buffer, node: SyntaxWord, known: Known): Word {
  const value = wordValue(source, node, known);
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
  if (assign.value) return toWord(source, assign.value, known);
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
  delimiter !== null &&
  delimiter.parts.some(
    (part) => part.type !== 'Lit' || part.value.includes('\\'),
  );

// What a redirection of a statement's stdin feeds it: nothing, a text that this shell fills
// in (a heredoc, whose expansions it fills unless its delimiter is quoted, or a
// here-string), or a text the walk cannot know (an expansion it cannot resolve, a file
// with `<`, a file descriptor with `<&`). The last redirection of stdin wins.
export type Fed =
  | { readonly kind: 'none' }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'unknown' };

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

export function stdinFed(source: Buffer, stmt: Stmt, known: Known): Fed {
  let fed: Fed = { kind: 'none' };
  for (const redirect of stmt.redirs) {
    if (redirect.n !== null && redirect.n.value !== '0') continue;
    if (
      (redirect.op === RedirOperator.Hdoc ||
        redirect.op === RedirOperator.DashHdoc) &&
      redirect.hdoc
    ) {
      if (literalHeredoc(redirect.word)) {
        fed = { kind: 'text', text: heredocBody(source, redirect.hdoc) };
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
        ? { kind: 'text', text: values.join('') }
        : UNKNOWN;
    } else if (redirect.op === RedirOperator.WordHdoc && redirect.word) {
      const value = wordValue(source, redirect.word, known);
      fed = value === null ? UNKNOWN : { kind: 'text', text: `${value}\n` };
    } else if (STDIN_FROM_FILE.has(redirect.op))
      fed =
        redirect.op === RedirOperator.DplIn &&
        redirect.word !== null &&
        nodeText(source, redirect.word) === '-'
          ? { kind: 'none' }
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
