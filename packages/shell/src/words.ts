import type {
  Assign,
  Redirect,
  Stmt,
  Word as SyntaxWord,
  WordPart,
} from 'sh-syntax/sync';
import { RedirOperator } from 'sh-syntax/sync';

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

// The value of a word, or null when an expansion the walk cannot resolve sits in it.
export function wordValue(
  source: Buffer,
  word: { readonly parts: readonly WordPart[] },
  known: Known,
  quoted = false,
): string | null {
  let out = '';
  for (const [i, part] of word.parts.entries()) {
    let value: string | null = null;
    if (part.type === 'Lit') {
      value = quoted ? unescapeDouble(part.value) : unescape(part.value);
      if (!quoted && i === 0 && (value === '~' || value.startsWith('~/')))
        value = known.home === null ? null : known.home + value.slice(1);
      // `~user` is another user's home, which the walk does not know.
      else if (!quoted && i === 0 && value.startsWith('~')) return null;
    } else if (part.type === 'SglQuoted')
      value = part.dollar ? unescapeAnsiC(part.value) : part.value;
    else if (part.type === 'DblQuoted')
      value = wordValue(source, part, known, true);
    else if (part.type === 'ParamExp') value = paramValue(source, part, known);
    if (value === null) return null;
    out += value;
  }
  return out;
}

// The text after quote removal with expansions kept as written: the script that a
// nested `-c` word runs (the outer shell fills the expansions in).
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

// The text of a word that this shell hands to another shell as part of a joined string
// (ssh's command, watch's): the expansions are filled in here, so one whose value the walk
// does not know becomes `$_`, a word of unknown value there, and not text in this shell's
// language.
export function filledText(
  source: Buffer,
  word: { readonly parts: readonly WordPart[] },
  known: Known,
  quoted = false,
): string {
  return word.parts
    .map((part) => {
      if (part.type === 'Lit')
        return quoted ? unescapeDouble(part.value) : unescape(part.value);
      if (part.type === 'SglQuoted')
        return part.dollar ? unescapeAnsiC(part.value) : part.value;
      if (part.type === 'DblQuoted')
        return filledText(source, part, known, true);
      return wordValue(source, { parts: [part] }, known) ?? '$_';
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

// The text a heredoc or here-string on `stmt` feeds to its stdin, or null.
export function stdinText(source: Buffer, stmt: Stmt): string | null {
  for (const redirect of stmt.redirs) {
    if (
      (redirect.op === RedirOperator.Hdoc ||
        redirect.op === RedirOperator.DashHdoc) &&
      redirect.hdoc
    )
      return heredocBody(source, redirect.hdoc);
    if (redirect.op === RedirOperator.WordHdoc && redirect.word)
      return scriptText(source, redirect.word);
  }
  return null;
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
