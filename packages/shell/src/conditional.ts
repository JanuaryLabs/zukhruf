import { BinTestOperator, type TestExpr, UnTestOperator } from 'sh-syntax/sync';

import type { ShellOptions } from './options.ts';
import type { ShellVariant } from './shell-variant.ts';
import { DECIMAL } from './words.ts';

// What a test gives: true where it passes, false where it fails, and null where the walk
// cannot tell (an operand it does not know, a file test, a pattern or a form the shells
// differ on).
type Status = boolean | null;

const not = (status: Status): Status => (status === null ? null : !status);

// The integers of an integer comparison, as decimal integers that fit the shell's
// integers: 32 bits in mksh R59c, in `[` and in `[[ ]]` alike (probed: `[ 2147483648 -gt
// 1 ]` fails, `[ 4294967296 -eq 0 ]` passes), and 64 bits in bash, dash and zsh. A leading
// 0 (octal in `[[ ]]`, decimal in `[`), a sign or spaces, which the shells read apart, and
// any other text are not known.
function integers(
  a: string,
  b: string,
  variant: ShellVariant,
): readonly [bigint, bigint] | null {
  if (!DECIMAL.test(a) || !DECIMAL.test(b)) return null;
  const [x, y] = [BigInt(a), BigInt(b)];
  const bits = variant === 'mksh' ? 32 : 64;
  const fits = (n: bigint) => n === BigInt.asIntN(bits, n);
  return fits(x) && fits(y) ? [x, y] : null;
}

const INTEGER: ReadonlyMap<string, (x: bigint, y: bigint) => boolean> = new Map(
  [
    ['-eq', (x, y) => x === y],
    ['-ne', (x, y) => x !== y],
    ['-lt', (x, y) => x < y],
    ['-le', (x, y) => x <= y],
    ['-gt', (x, y) => x > y],
    ['-ge', (x, y) => x >= y],
  ],
);

const INTEGER_OPERATORS: ReadonlyMap<number, string> = new Map([
  [BinTestOperator.TsEql, '-eq'],
  [BinTestOperator.TsNeq, '-ne'],
  [BinTestOperator.TsLss, '-lt'],
  [BinTestOperator.TsLeq, '-le'],
  [BinTestOperator.TsGtr, '-gt'],
  [BinTestOperator.TsGeq, '-ge'],
]);

// The binary primaries of `test` (POSIX.1-2024 test, bash 5.3 test.c, dash 0.5.13
// bltin/test.c, zsh 5.9.1 cond.c): undefined where `op` is none, so the forms of fewer
// operands apply. `==` is bash's: dash refuses it, and zsh reads an unquoted `==` as an
// `=` expansion first. `<`, `>`, -ef, -nt and -ot compare by locale or by file.
function binary(
  a: string,
  op: string,
  b: string,
  variant: ShellVariant,
): Status | undefined {
  if (op === '=' || (op === '==' && variant === 'bash')) return a === b;
  if (op === '!=') return a !== b;
  if (op === '-a') return a !== '' && b !== '';
  if (op === '-o') return a !== '' || b !== '';
  const compare = INTEGER.get(op);
  if (compare !== undefined) {
    const read = integers(a, b, variant);
    return read === null ? null : compare(...read);
  }
  if (['==', '<', '>', '-ef', '-nt', '-ot'].includes(op)) return null;
  return undefined;
}

// Whether dash may read a first operand as an operator where -a or -o follows it: dash's
// testcmd takes three operands as a binary test only where the middle one is a BINOP, and
// -a and -o are BBINOP, so `!`, `(` and each unary primary keep their meaning there
// (dash 0.5.13 bltin/test.c; probed: `[ ! -a b ]` and `[ -z -a y ]` fail with
// "unexpected operator"). Any word that starts with `-` is taken for a primary.
const operatorFirst = (a: string): boolean =>
  a === '!' || a === '(' || (a.startsWith('-') && a.length > 1);

// `test` and `[` by the number of their operands, as POSIX gives it for up to four, which
// bash follows; dash, zsh and mksh read three operands joined by -a or -o apart where
// the first may be an operator (see operatorFirst), and five or more go through each
// shell's own precedence, which the walk does not read. A unary primary other than -n and
// -z tests a file.
function operands(args: readonly string[], variant: ShellVariant): Status {
  const [a = '', b = '', c = '', d = ''] = args;
  switch (args.length) {
    case 0:
      return false;
    case 1:
      return a !== '';
    case 2:
      if (a === '!') return b === '';
      if (a === '-n') return b !== '';
      if (a === '-z') return b === '';
      return null;
    case 3: {
      if (variant !== 'bash' && (b === '-a' || b === '-o') && operatorFirst(a))
        return null;
      const tested = binary(a, b, c, variant);
      if (tested !== undefined) return tested;
      if (a === '!') return not(operands([b, c], variant));
      if (a === '(' && c === ')') return b !== '';
      return null;
    }
    case 4:
      if (a === '!') return not(operands([b, c, d], variant));
      if (a === '(' && d === ')') return operands([b, c], variant);
      return null;
    default:
      return null;
  }
}

// Whether `-t` may test standard output where it stands alone: zsh reads a lone `-t` as
// `-t 1` unless posix_builtins is set (Src/cond.c; probed: `[ -t ]` fails with no
// terminal, and passes after `emulate sh`); bash, dash and mksh R59c read it as a word.
const ttyDefault = (options: ShellOptions): boolean =>
  options.variant === 'zsh' && options.posixBuiltins !== true;

/**
 * The status of `test` or `[` with `args`, the words after its name, each null where the
 * walk does not know it as one field, in a shell with `options`.
 */
export function testStatus(
  name: 'test' | '[',
  args: readonly (string | null)[],
  options: ShellOptions,
): Status {
  const given = name === '[' ? args.slice(0, -1) : args;
  if (name === '[' && args.at(-1) !== ']') return null;
  const known = given.filter((arg) => arg !== null);
  if (known.length !== given.length) return null;
  if (ttyDefault(options) && known.includes('-t')) return null;
  return operands(known, options.variant);
}

// A word of `[[ ]]`: its value where the walk knows it, and whether it is a pattern of
// its own (an unquoted part that may hold a pattern character).
export interface ConditionalWord {
  readonly value: string | null;
  readonly literal: boolean;
}

// Whether = == and != of `[[ ]]` may match with case ignored: under bash's nocasematch,
// which a quoted right side does not escape (see options.ts). sh has no `[[ ]]`.
const caseless = (options: ShellOptions): boolean =>
  options.variant === 'bash' && options.nocasematch !== false;

/**
 * The status of the expression of `[[ ]]` (bash 5.3, zsh 5.9.1, mksh R59c) in a shell
 * with `options`, with `word` giving each word. `&&`, `||`, `!` and parentheses follow
 * from their parts; = == != decide where the right side is literal (two texts that
 * differ only where nocasematch may hold, as one may match the other with case ignored),
 * and the integer comparisons where both sides are decimal integers, which `[[ ]]` reads
 * as arithmetic. =~, < and > and every file test are not known.
 */
export function conditionalStatus(
  x: TestExpr | null,
  options: ShellOptions,
  word: (x: TestExpr & { type: 'Word' }) => ConditionalWord,
): Status {
  if (x === null) return null;
  const status = (y: TestExpr | null) => conditionalStatus(y, options, word);
  switch (x.type) {
    case 'Word': {
      const { value } = word(x);
      return value === null ? null : value !== '';
    }
    case 'ParenTest':
      return status(x.x);
    case 'UnaryTest': {
      if (x.op === UnTestOperator.TsNot) return not(status(x.x));
      if (x.x?.type !== 'Word') return null;
      const { value } = word(x.x);
      if (value === null) return null;
      if (x.op === UnTestOperator.TsEmpStr) return value === '';
      if (x.op === UnTestOperator.TsNempStr) return value !== '';
      return null;
    }
    case 'BinaryTest': {
      if (x.op === BinTestOperator.AndTest) {
        const left = status(x.x);
        if (left === false) return false;
        const right = status(x.y);
        if (right === false) return false;
        return left === true ? right : null;
      }
      if (x.op === BinTestOperator.OrTest) {
        const left = status(x.x);
        if (left === true) return true;
        const right = status(x.y);
        if (right === true) return true;
        return left === false ? right : null;
      }
      if (x.x?.type !== 'Word' || x.y?.type !== 'Word') return null;
      const a = word(x.x);
      const b = word(x.y);
      if (a.value === null || b.value === null) return null;
      if (
        x.op === BinTestOperator.TsMatch ||
        x.op === BinTestOperator.TsMatchShort ||
        x.op === BinTestOperator.TsNoMatch
      ) {
        if (!b.literal) return null;
        if (a.value !== b.value && caseless(options)) return null;
        return (a.value === b.value) === (x.op !== BinTestOperator.TsNoMatch);
      }
      const name = INTEGER_OPERATORS.get(x.op);
      if (name === undefined) return null;
      const read = integers(a.value, b.value, options.variant);
      return read === null ? null : INTEGER.get(name)!(...read);
    }
  }
}
