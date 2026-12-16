import type { Word as SyntaxWord } from 'sh-syntax/sync';

// A word of a simple command as the wrapper table reads it: its value (null when the walk
// does not know it), and `written`, the value when known, else the word as written.
export interface Lexeme {
  readonly node: SyntaxWord;
  readonly value: string | null;
  readonly written: string;
}

const unquote = (word: string) => word.replace(/^(['"])(.*)\1$/s, '$2');

export const baseName = (path: string): string => path.split('/').at(-1)!;

// A word that runs the command after its own options, as its synopsis gives them:
// `flags` take no value, `values` take the rest of the cluster or the next word, `long`
// are whole words that take no value, `longValues` take `=value` or the next word, and
// `operands` reads what stands between the options and the command. `path` is true for a
// program, which a path such as /usr/bin/time also names. `folder` names the options whose
// value is the folder the command starts in (env -C, sudo -D, pnpm -C), and `split` env's
// -S, whose string env splits into words that it reads in its place. `call` names the
// options whose value is a script for sh (npx -c), and `shell` the flags that make the
// command's words a script for sh (pnpm exec -c). `then` is a subcommand that must follow
// the options, with options of its own (pnpm exec).
export interface Wrapper {
  readonly flags: string;
  readonly values: string;
  readonly long: readonly string[];
  readonly longValues: readonly string[];
  readonly operands: (words: readonly Lexeme[], i: number) => number | null;
  readonly path: boolean;
  readonly folder: readonly string[];
  readonly split: readonly string[];
  readonly call: readonly string[];
  readonly shell: readonly string[];
  readonly then: { readonly word: string; readonly wrapper: Wrapper } | null;
}

const noOperands = (_words: readonly Lexeme[], i: number) => i;
const assignments =
  (pattern: RegExp) => (words: readonly Lexeme[], i: number) => {
    let j = i;
    while (j < words.length && pattern.test(unquote(words[j]!.written))) j += 1;
    return j;
  };
const DURATION = /^(?:\d+(?:\.\d+)?[smhd]?|\$\{?[A-Za-z_]\w*\}?)$/;
const duration = (words: readonly Lexeme[], i: number) =>
  i < words.length && DURATION.test(unquote(words[i]!.written)) ? i + 1 : null;
const plain = (path: boolean): Wrapper => ({
  flags: '',
  values: '',
  long: [],
  longValues: [],
  operands: noOperands,
  path,
  folder: [],
  split: [],
  call: [],
  shell: [],
  then: null,
});
// zsh's precommand modifiers run a builtin such as cd in this shell.
const PRECOMMANDS: [string, Wrapper][] = [
  ['command', { ...plain(false), flags: 'p' }],
  ['builtin', plain(false)],
  ['noglob', plain(false)],
  ['nocorrect', plain(false)],
];
// The words that keep a builtin in this shell, so a `cd` after them moves this shell.
export const SHELL_PRECOMMANDS: ReadonlyMap<string, Wrapper> = new Map([
  ...PRECOMMANDS,
  ['time', plain(false)],
]);
// The `time` keyword, and /usr/bin/time with its options. mvdan/sh leaves the options of
// the keyword in the words of the command it times: `time -o f git …`.
export const TIME: Wrapper = { ...plain(true), flags: 'alhp', values: 'o' };
// GNU and BSD timeout.
const timeout: Wrapper = {
  ...plain(true),
  flags: 'fpv',
  values: 'ks',
  long: ['--foreground', '--preserve-status', '--verbose'],
  longValues: ['--kill-after', '--signal'],
  operands: duration,
};
// pnpm's options before `exec` (pnpm.io/cli/exec, /filtering, /pnpm-cli), then exec's own.
const PNPM_EXEC: Wrapper = {
  ...plain(true),
  flags: 'rc',
  values: 'F',
  long: [
    '--recursive',
    '--parallel',
    '--no-reporter-hide-prefix',
    '--report-summary',
    '--shell-mode',
  ],
  longValues: ['--resume-from', '--filter'],
  shell: ['-c', '--shell-mode'],
};
// npm-exec(1): npm exec [--package=<pkg>]… -- <cmd> [args…], npm exec -c '<cmd> [args…]',
// and its short form npx.
const NPM_EXEC: Wrapper = {
  ...plain(true),
  flags: 'y',
  values: 'pwc',
  long: ['--yes', '--no', '--workspaces', '--include-workspace-root'],
  longValues: ['--package', '--workspace', '--call'],
  call: ['-c', '--call'],
};
// xargs runs its command with more operands from stdin, so it is no wrapper: see the walk.
export const WRAPPERS: ReadonlyMap<string, Wrapper> = new Map([
  ...PRECOMMANDS,
  ['exec', { ...plain(false), flags: 'cl', values: 'a' }],
  ['time', TIME],
  ['timeout', timeout],
  ['gtimeout', timeout],
  ['nice', { ...plain(true), values: 'n' }],
  [
    'env',
    {
      ...plain(true),
      flags: 'iv0',
      values: 'uCPS',
      long: ['-', '--ignore-environment', '--null'],
      longValues: ['--unset', '--chdir', '--split-string'],
      operands: assignments(/^[^=]+=/),
      folder: ['-C', '--chdir'],
      split: ['-S', '--split-string'],
    },
  ],
  ['caffeinate', { ...plain(true), flags: 'dimsu', values: 'tw' }],
  ['nohup', plain(true)],
  [
    'sudo',
    {
      ...plain(true),
      flags: 'AbEHiknPSs',
      values: 'CDghpRTUu',
      long: [
        '--askpass',
        '--background',
        '--login',
        '--non-interactive',
        '--preserve-env',
        '--preserve-groups',
        '--set-home',
        '--shell',
        '--stdin',
      ],
      longValues: [
        '--chdir',
        '--chroot',
        '--close-from',
        '--command-timeout',
        '--group',
        '--host',
        '--other-user',
        '--prompt',
        '--user',
      ],
      operands: assignments(/^[A-Za-z_]\w*=/),
      folder: ['-D', '--chdir'],
    },
  ],
  ['npx', NPM_EXEC],
  // npm-exec(1): npx is the short form of `npm exec`, which takes the same options.
  [
    'npm',
    {
      ...plain(true),
      flags: 'y',
      values: 'w',
      long: ['--yes', '--no', '--workspaces', '--include-workspace-root'],
      longValues: ['--workspace'],
      then: { word: 'exec', wrapper: NPM_EXEC },
    },
  ],
  // pnpx is pnpm dlx (pnpm.io/cli/dlx).
  [
    'pnpx',
    {
      ...plain(true),
      flags: 'cs',
      long: ['--shell-mode', '--silent'],
      longValues: ['--package', '--allow-build'],
      shell: ['-c', '--shell-mode'],
    },
  ],
  [
    'pnpm',
    {
      ...plain(true),
      flags: 'rw',
      values: 'CF',
      long: ['--recursive', '--workspace-root'],
      longValues: ['--dir', '--filter'],
      folder: ['-C', '--dir'],
      then: { word: 'exec', wrapper: PNPM_EXEC },
    },
  ],
  // bun.com/docs/pm/bunx.
  [
    'bunx',
    {
      ...plain(true),
      values: 'p',
      long: ['--bun', '--no-install', '--verbose', '--silent'],
      longValues: ['--package'],
    },
  ],
]);

// What a wrapper and its options leave: the index of the next word, with the folders its
// options name (null for one the walk does not know); env's -S string with the words
// before it (`options`, as written) and the index after it; the script of a runner's
// -c option; or, for a runner in shell mode, the index of the words it joins into a script.
export type Unwrapped =
  | {
      readonly kind: 'next';
      readonly at: number;
      readonly folders: readonly (string | null)[];
    }
  | {
      readonly kind: 'split';
      readonly options: readonly string[];
      readonly string: string | null;
      readonly at: number;
    }
  | {
      readonly kind: 'call';
      readonly script: string | null;
      readonly folders: readonly (string | null)[];
    }
  | {
      readonly kind: 'shell';
      readonly at: number;
      readonly folders: readonly (string | null)[];
    };

// The words after a wrapper's options from `from` on, or null when they do not fit its
// synopsis. `source` gives a word as written.
export function unwrap(
  wrapper: Wrapper,
  words: readonly Lexeme[],
  from: number,
  source: (i: number) => string,
): Unwrapped | null {
  const folders: (string | null)[] = [];
  let shellMode = false;
  let j = from;
  for (; j < words.length; j += 1) {
    const word = unquote(words[j]!.written);
    if (word === '--') {
      j += 1;
      break;
    }
    const start = j;
    // The value of the option at `start`: the rest of its word after `cut` characters, or
    // the next word.
    const optionValue = (cut: number) =>
      cut < word.length
        ? (words[start]!.value?.slice(cut) ?? null)
        : (words[(j += 1)]?.value ?? null);
    let option: string;
    let value: string | null;
    let before = '';
    if (wrapper.long.includes(word.split('=')[0]!)) {
      if (wrapper.shell.includes(word)) shellMode = true;
      continue;
    }
    if (word.startsWith('--')) {
      option = word.split('=')[0]!;
      if (!wrapper.longValues.includes(option)) return null;
      value = optionValue(word.includes('=') ? option.length + 1 : word.length);
    } else {
      if (!/^-./.test(word)) break;
      let k = 1;
      while (k < word.length && wrapper.flags.includes(word[k]!)) k += 1;
      const cluster = word.slice(1, k);
      if (
        wrapper.shell.some(
          (flag) => /^-.$/.test(flag) && cluster.includes(flag[1]!),
        )
      )
        shellMode = true;
      if (k === word.length) continue;
      if (!wrapper.values.includes(word[k]!)) return null;
      option = `-${word[k]}`;
      before = cluster;
      value = optionValue(k + 1);
    }
    if (wrapper.split.includes(option))
      return {
        kind: 'split',
        options: [
          ...Array.from({ length: start - from }, (_, i) => source(from + i)),
          ...(before ? [`-${before}`] : []),
        ],
        string: value,
        at: j + 1,
      };
    if (wrapper.call.includes(option))
      return { kind: 'call', script: value, folders };
    if (wrapper.folder.includes(option)) folders.push(value);
  }
  if (wrapper.then !== null) {
    if (
      words[j] === undefined ||
      unquote(words[j]!.written) !== wrapper.then.word
    )
      return null;
    const after = unwrap(wrapper.then.wrapper, words, j + 1, source);
    if (after === null || after.kind === 'split') return after;
    return { ...after, folders: [...folders, ...after.folders] };
  }
  const at = wrapper.operands(words, j);
  if (at === null) return null;
  return shellMode
    ? { kind: 'shell', at, folders }
    : { kind: 'next', at, folders };
}

// The programs that run a command given in their words, which the walk yields as a
// simple command of its own. xargs adds operands from stdin after the command's words.
export const XARGS: Wrapper = {
  ...plain(true),
  flags: '0oprtx',
  values: 'EIJLnPRSsad',
  long: [
    '--null',
    '--no-run-if-empty',
    '--verbose',
    '--interactive',
    '--exit',
    '--open-tty',
  ],
  longValues: [
    '--arg-file',
    '--delimiter',
    '--eof',
    '--replace',
    '--max-lines',
    '--max-args',
    '--max-procs',
    '--max-chars',
    '--process-slot-var',
  ],
};
// ssh's options from OpenSSH's synopsis, then the host: the words after it are the command
// the remote shell runs.
export const SSH: Wrapper = {
  ...plain(true),
  flags: '46AaCfGgKkMNnqsTtVvXxYy',
  values: 'BbcDEeFIiJLlmOoPpQRSWw',
  operands: (words, i) => (i < words.length ? i + 1 : null),
};
// watch's options (procps-ng and the BSD port), then the command it runs through sh -c.
export const WATCH: Wrapper = {
  ...plain(true),
  flags: 'bcdeghprtwxC',
  values: 'nq',
  long: [
    '--beep',
    '--color',
    '--no-color',
    '--differences',
    '--errexit',
    '--chgexit',
    '--no-title',
    '--exec',
    '--precise',
    '--no-wrap',
    '--no-rerun',
  ],
  longValues: ['--interval', '--equexit'],
};
// The find actions that run a command up to `;` or `+`; -execdir and -okdir run it in the
// folder of each file.
export const FIND_RUNS: ReadonlyMap<string, 'here' | 'file'> = new Map([
  ['-exec', 'here'],
  ['-ok', 'here'],
  ['-execdir', 'file'],
  ['-okdir', 'file'],
]);
// The options of `docker run` and `docker exec` that take no value; any other takes one,
// after `=` or as the next word.
const DOCKER_FLAGS = new Set([
  '--rm',
  '--init',
  '--privileged',
  '--interactive',
  '--tty',
  '--detach',
  '--read-only',
  '--publish-all',
  '--no-healthcheck',
  '--oom-kill-disable',
  '--sig-proxy',
  '--quiet',
]);
const DOCKER_GLOBAL_FLAGS = new Set(['-D', '--debug', '--tls', '--tlsverify']);

// Where the command of `docker [container] run|exec … <image|container> <command>` starts,
// or null when the words are no such call.
export function dockerCommand(words: readonly string[]): number | null {
  let i = 1;
  while (i < words.length && words[i]!.startsWith('-'))
    i += words[i]!.includes('=') || DOCKER_GLOBAL_FLAGS.has(words[i]!) ? 1 : 2;
  if (words[i] === 'container') i += 1;
  if (words[i] !== 'run' && words[i] !== 'exec') return null;
  for (i += 1; i < words.length; i += 1) {
    const word = words[i]!;
    if (word === '--') {
      i += 1;
      break;
    }
    if (!word.startsWith('-')) break;
    if (word.includes('=') || DOCKER_FLAGS.has(word)) continue;
    // -i, -t, -d and -P take no value, alone or in a cluster such as -it.
    if (!word.startsWith('--') && /^-[itdP]+$/.test(word)) continue;
    i += 1;
  }
  return i + 1 < words.length ? i + 1 : null;
}
