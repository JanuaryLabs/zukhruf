import { hash } from 'node:crypto';

import type { Reached, Start } from '../index.ts';
import { nth } from '../nth.ts';
import { type FoundShell, printedIn, walkStart } from './real-shells.ts';

/** A line that fixes what the shell knows before a word, and what the walk may know of it. */
export interface Setup {
  /** The commands that run before each word. */
  readonly line: string;
  /** The variables the shell starts with; the walk knows only their names. */
  readonly environment: Readonly<Record<string, string>>;
}

/** A setup, and the words to expand under it. */
export interface Batch {
  readonly setup: Setup;
  /** Each word as its parts: the word is their text, joined. */
  readonly words: readonly (readonly string[])[];
}

/** The files of the folder that a pattern matches against. */
export const FILES: readonly string[] = ['1', 'a', 'a b', 'ab', 'b', 'x1'];

const VALUES: readonly string[] = [
  '',
  'a',
  'b',
  '1',
  'a b',
  'a 1 b',
  ' a',
  'b ',
  ' ',
  'a*',
  '?',
  '[ab',
  'b]',
  '[ab]',
  '+(a)',
  '{a,b}',
  '~',
  'a:b',
  ':a',
  'a::b:',
  'a/b',
  '-1',
  String.raw`a\b`,
  'a\tb',
];
const VARIABLES = ['x', 'y', 'z'] as const;
// Each name a part of a word reads, and what a `${!r}` or a nameref may name.
const REFERENCES = [
  'x',
  'y',
  'a',
  'a[@]',
  'a[*]',
  'a[0]',
  'n',
  '1',
  '@',
  '*',
  '#',
];
const NAMED = ['x', 'y', 'z', 'a', 'a[@]', 'a[*]', 'a[0]', 'u'];
const IFS = [
  "IFS=':'",
  "IFS='/'",
  "IFS='1'",
  "IFS='-'",
  "IFS='aB'",
  "IFS='='",
  "IFS='~'",
  "IFS=''",
  "IFS=' :'",
  'IFS=$y',
  'unset IFS',
];

const LITERALS: readonly string[] = [
  'a',
  'b',
  '1',
  '-',
  ':',
  '/',
  ',',
  '=',
  'a=',
  'a:~',
  '~',
  '*',
  '?',
  '[',
  ']',
  '[ab]',
  '{',
  '}',
  '{a,b}',
  '{1..3}',
  '{a,{b,1}}',
  '{a{b},1}',
  '+(a)',
  String.raw`\*`,
  String.raw`\ `,
  String.raw`\{`,
];
const QUOTED: readonly string[] = [
  "''",
  "'a b'",
  "'*'",
  "'['",
  "']'",
  "'~'",
  "$'a b'",
  String.raw`$'\t'`,
  String.raw`$'\x2a'`,
];
// The text that a part may hold between "…".
const INNER_TEXT: readonly string[] = [
  'a',
  ' ',
  'a b',
  '*',
  '[ab]',
  '{a,b}',
  '~',
  String.raw`\$x`,
  '<(:)',
];
// The expansions, which stand in a word unquoted or between "…": those the walk may read, and
// those it always calls unknown.
const READ: readonly string[] = [
  '$x',
  '${x}',
  '$y',
  '${y}',
  '${z}',
  '${n}',
  '${!r}',
  '${#x}',
  '${#n}',
  '$1',
  '$2',
  '$?',
  '$#',
  '$$',
  '$@',
  '$*',
  '${@}',
  '$((1+2))',
  '$((1-2))',
  '$((x))',
];
const UNREAD: readonly string[] = [
  '${x:-a}',
  '${x:-a b}',
  '${x:-$y}',
  '${x:-$@}',
  '${x:+a b}',
  '${x:+}',
  '${x#a}',
  '${x//a/ }',
  '${@:2}',
  '${a}',
  '${a[0]}',
  '${a[@]}',
  '${a[*]}',
  '${#a[@]}',
  '${!n}',
  "$(printf 'a b')",
  '$(:)',
  "`printf 'a b'`",
  '$-',
];
const PROCESS = '<(:)';

/**
 * The words that a run of the generator found the walk wrong about, cut to the parts that
 * matter: a separator or nothing at an end of a parameter, and what bash splits beside a
 * `"$@"`.
 */
export const FOUND: readonly Batch[] = [
  {
    setup: { line: "set -- '' a; IFS=:", environment: {} },
    words: [['$*'], ['$@'], ['$@', '""']],
  },
  {
    setup: { line: "set -- 'a:' b; IFS=:", environment: {} },
    words: [['$*'], ['$@']],
  },
  {
    setup: { line: "set -- a ':b'; IFS=' :'", environment: {} },
    words: [['$*'], ['$@']],
  },
  {
    setup: { line: 'set -- a; IFS=0123456789h-', environment: {} },
    words: [
      ['"$((1-2))$@"'],
      ['"${#x}$@"'],
      ['"$#$@"'],
      ['"$?$@"'],
      ['"$$$@"'],
      ['"$-$@"'],
    ],
  },
  {
    setup: { line: 'set -- a; IFS=2', environment: {} },
    words: [['"$((121))$@"']],
  },
  {
    setup: { line: "set -- a; IFS='/~'", environment: {} },
    words: [
      ['<(:)', '"$@"'],
      ['~', '"$@"'],
    ],
  },
  {
    setup: { line: 'set -- a; IFS=$y', environment: { y: '1/~' } },
    words: [['"$((1))$@"'], ['<(:)', '"$@"'], ['~', '"$@"']],
  },
];

/**
 * The `count` batches of `seed`, each of `size` words: a word is one to four parts, each a
 * literal, a quoted text, an expansion, a process substitution or a "…" of up to three
 * parts. The same seed gives the same batches on every machine.
 */
export function* generatedWords(
  seed: string,
  count: number,
  size: number,
): Generator<Batch, void, undefined> {
  let drawn = 0;
  const below = (limit: number) => {
    drawn += 1;
    return hash('sha256', `${seed}:${drawn}`, 'buffer').readUInt32LE() % limit;
  };
  const one = <T>(items: readonly T[]): T => {
    const item = items[below(items.length)];
    if (item === undefined) throw new RangeError('no item to draw from');
    return item;
  };
  const some = <T>(most: number, draw: () => T): T[] =>
    Array.from({ length: below(most + 1) }, draw);
  const expansion = () => one(below(4) === 0 ? UNREAD : READ);
  const literal = (value: string) => `'${value}'`;

  const setup = (): Setup => {
    const environment: Record<string, string> = {};
    const lines = ['shopt -s extglob'];
    // Each variable is set on the line, or by the environment, or nowhere.
    const place = (name: string, values: readonly string[]) => {
      const where = below(5);
      if (where < 3) lines.push(`${name}=${literal(one(values))}`);
      else if (where === 3) environment[name] = one(values);
    };
    for (const name of VARIABLES) place(name, VALUES);
    place('r', REFERENCES);
    lines.push(
      `a=(${some(2, () => literal(one(VALUES))).join(' ')})`,
      `declare -n n=${literal(one(NAMED))}`,
      `set -- ${some(3, () => one([literal(one(VALUES)), literal(one(VALUES)), "''", '"$y"', '$y'])).join(' ')}`,
    );
    if (below(2) === 0) lines.push(one(IFS));
    if (below(4) === 0) lines.push('set -f');
    return { line: lines.join('\n'), environment };
  };
  const quoted = () =>
    `"${some(3, () => (below(3) === 0 ? one(INNER_TEXT) : expansion())).join('')}"`;
  const part = () => {
    const kind = below(12);
    if (kind < 3) return one(LITERALS);
    if (kind < 4) return one(QUOTED);
    if (kind < 7) return quoted();
    return kind < 11 ? expansion() : PROCESS;
  };
  for (let i = 0; i < count; i += 1)
    yield {
      setup: setup(),
      words: Array.from({ length: size }, () => [part(), ...some(3, part)]),
    };
}

/**
 * The fields of a word: each one's value, or null for a field of a value the walk does not
 * know; null for the whole where the walk does not know how many there are.
 */
export type Fields = readonly (string | null)[] | null;

// A function that prints how many words it gets, and each of them.
const PRINT = String.raw`f() { printf '%s\0' "$#" "$@"; }`;

/**
 * The line that gives each word of a batch, after its number, to a function that prints its
 * words: each call in a subshell, so that a word whose expansion fails ends only that one.
 */
export const batchLine = ({ setup, words }: Batch): string =>
  [
    setup.line,
    PRINT,
    ...words.map((parts, i) => `( f ${i} ${parts.join('')} )`),
  ].join('\n');

/** The start of the walk of a batch: it knows the names of the setup's variables, no value. */
export function batchStart({ setup }: Batch): Start {
  const start = walkStart({});
  return {
    ...start,
    environment: {
      ...start.environment,
      variables: new Map([
        ...start.environment.variables,
        ...Object.keys(setup.environment).map(
          (name) => [name, { kind: 'unknown' }] as const,
        ),
      ]),
    },
  };
}

/** The fields `shell` makes of each word of a batch, by the word's number; an expansion that fails has none. */
export async function realFields(
  shell: FoundShell,
  batch: Batch,
  signal: AbortSignal,
  files: readonly string[] = FILES,
): Promise<ReadonlyMap<number, readonly string[]>> {
  const printed = await printedIn(
    shell,
    batchLine(batch),
    batch.setup.environment,
    files,
    signal,
  );
  const texts = printed.split('\0');
  const fields = new Map<number, readonly string[]>();
  for (let at = 0; at < texts.length - 1;) {
    const next = at + 1 + Number(nth(texts, at));
    const [word, ...values] = texts.slice(at + 1, next);
    fields.set(Number(word), values);
    at = next;
  }
  return fields;
}

/**
 * The fields the walk gives each word of a batch, in order: the words of the function's
 * printf, whose `$#` is known only where the walk knows how many words the call has.
 */
export const walkFields = (reached: readonly Reached[]): Fields[] =>
  reached.flatMap((item) => {
    if (item.kind !== 'program' || item.name !== 'printf') return [];
    const [format, count, , ...fields] = item.args;
    if (format?.text !== String.raw`%s\0`) return [];
    return count?.kind === 'known'
      ? [fields.map((word) => (word.kind === 'known' ? word.value : null))]
      : [null];
  });

/** Whether `fields` says nothing false of `real`: a null says nothing. */
export const holds = (fields: Fields, real: readonly string[]): boolean =>
  fields === null ||
  (fields.length === real.length &&
    fields.every((value, i) => value === null || value === real[i]));
