// The words env makes of the string of its -S, by the rules of its two owners: GNU
// coreutils (src/env.c build_argv at master ea11dff2) and Apple (shell_cmds-329
// env/envopts.c split_spaces and expand_vars). They are not a shell's rules: `;`, `|` and
// `>` are plain characters.
import { isDeepStrictEqual } from 'node:util';

// The words; `refused` where env stops with an error and runs nothing (error with
// EXIT_CANCELED in build_argv, errx in split_spaces and expand_vars); or `unknown`, where
// the walk does not know a variable of the string, or the owners give different answers.
type Split =
  | { readonly kind: 'words'; readonly words: readonly string[] }
  | { readonly kind: 'refused' }
  | { readonly kind: 'unknown' };

// C_ISSPACE_CHARS, and isspace in the C locale.
const BLANK = /[ \t\n\v\f\r]/;

// The character after a backslash that both owners read alike in and outside double quotes.
const ESCAPES: ReadonlyMap<string, string> = new Map([
  ['"', '"'],
  ['#', '#'],
  ['$', '$'],
  ["'", "'"],
  ['\\', '\\'],
  ['f', '\f'],
  ['n', '\n'],
  ['r', '\r'],
  ['t', '\t'],
  ['v', '\v'],
]);

// The string as one owner reads it. `variable` gives the value of a variable of env's own
// environment, null where the walk does not know it.
function splitAs(
  owner: 'gnu' | 'apple',
  text: string,
  variable: (name: string) => string | null,
): Split {
  const words: string[] = [];
  // The word being read, null between two words: an opening quote starts one.
  let word: string | null = null;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const char = text.charAt(i);
    const next = text.charAt(i + 1);
    // What the character adds to the word, null where it ends the word.
    let piece: string | null = char;
    if (char === quote) {
      quote = null;
      continue;
    } else if (quote === "'") {
      if (char === '\\' && (next === '\\' || next === "'")) {
        piece = next;
        i += 1;
      }
    } else if (char === '"' || (char === "'" && quote === null)) {
      quote = char;
      piece = '';
    } else if (char === '\\') {
      // `\c` ends the string outside double quotes.
      if (next === 'c' && quote === null) break;
      const escaped = ESCAPES.get(next);
      if (escaped !== undefined) piece = escaped;
      else if (next === '_') piece = quote === null ? null : ' ';
      // split_spaces keeps a blank after a backslash, which build_argv refuses.
      else if (owner === 'apple' && BLANK.test(next)) piece = next;
      else return { kind: 'refused' };
      i += 1;
    } else if (char === '$') {
      const name = /^\$\{([a-z_]\w*)\}/i.exec(text.slice(i))?.[1];
      if (name === undefined) return { kind: 'refused' };
      piece = variable(name);
      if (piece === null) return { kind: 'unknown' };
      i += '${}'.length + name.length - 1;
      // An empty value starts a word in build_argv, and none in expand_vars.
      if (owner === 'apple' && piece === '' && word === null) continue;
    } else if (quote === null && BLANK.test(char)) piece = null;
    // A `#` that starts a word is a comment, up to the end of the string.
    else if (char === '#' && word === null) break;
    if (piece !== null) word = word === null ? piece : word + piece;
    else if (word !== null) {
      words.push(word);
      word = null;
    }
  }
  if (quote !== null) return { kind: 'refused' };
  if (word !== null) words.push(word);
  return { kind: 'words', words };
}

export function splitString(
  text: string,
  variable: (name: string) => string | null,
): Split {
  const gnu = splitAs('gnu', text, variable);
  const apple = splitAs('apple', text, variable);
  return isDeepStrictEqual(gnu, apple) ? gnu : { kind: 'unknown' };
}
