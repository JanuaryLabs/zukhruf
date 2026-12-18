import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { test } from '@zukhruf/parameterized-test';

import { type Reached, ShellParser } from './index.ts';
import {
  type OracleStart,
  type RealShellName,
  VARIANT_OF,
  findShell,
  runIn,
  unexplained,
  walkStart,
} from './testing/real-shells.ts';

// The expected facts of each row come from the real shells, not from the row (ADR 0015): the
// test runs the line in bash, zsh or dash with a stub on PATH for each program, and fails
// where the shell started a program that no command of the walk explains.

const SH_SYNTAX = await WebAssembly.compile(
  await readFile(fileURLToPath(import.meta.resolve('sh-syntax/main.wasm'))),
);

// As mvdan/sh's REQUIRE_SHELLS: a machine that must run every shell fails where one is missing.
const REQUIRE_SHELLS = process.env['REQUIRE_SHELLS'] === '1';

async function walked(
  line: string,
  shell: RealShellName,
  start: OracleStart,
): Promise<Reached[]> {
  const parser = new ShellParser(SH_SYNTAX);
  return Array.fromAsync(
    parser.parse(line, VARIANT_OF[shell]).walk(walkStart(start)),
  );
}

// The line of each finding the reviews of the walk confirmed against bash (#9189), with the
// start its repro needs.
const BASH_ROWS: readonly (readonly [string, OracleStart])[] = [
  ['exit() { a; }; exit; git push', {}],
  ['enable -n exit; exit; git push', {}],
  ['exit 99999999999999999999; git push', {}],
  ['trap "git push" EXIT; trap a SIGEXIT; b', {}],
  [
    'shopt -s expand_aliases\nif a; then f() { alias g=rm; }; else f() { alias g=git; }; fi; f\ng push',
    {},
  ],
  ['x=git; if a; then f() { x=rm; }; else f() { y=1; }; fi; f; $x push', {}],
  ['f() { trap "git push" EXIT; }; trap - EXIT; f', {}],
  [
    'if no; then declare -i n; fi; n=" 5"; cd "d$n"; git push',
    { folders: ['d 5', 'd5'], failing: ['no'] },
  ],
  ['cd nowhere || git push', {}],
  ['sudo(){ git push; }; sudo ls', {}],
  ['f(){ $x push; }; x=ls; x=git f', {}],
  ['cd(){ :; }; if false; then cd=1; fi; unset cd; cd /tmp; git push', {}],
  ['set -a; f(){ git push; }; bash -c f', {}],
  ['x=ls; local x=git; $x push', {}],
  ['x=ls; n=x; declare "$n=git"; $x push', {}],
  ['x="cd /tmp"; eval "$x$y"; git push', {}],
  ['export "$n"; gx c', { environment: { n: 'G=/x' }, variables: ['G'] }],
  ['[ -n "$A" ] && export G=1; bash -c "G=/x; gx c"', { variables: ['G'] }],
  [
    'export G; read "$n" <<< /x; gx c',
    { environment: { n: 'G' }, variables: ['G'] },
  ],
  ['f(){ local -x G=2; gx c; }; f', { variables: ['G'] }],
  ['export G=1; f(){ local G=2; unset G; gx c; }; f', { variables: ['G'] }],
  ['f(){ local G=2; declare -gx G=3; }; f; gx c', { variables: ['G'] }],
  ['bash -a -c "G=1; gx c"', { variables: ['G'] }],
  ['shopt -s lastpipe; echo | export G=1; gx c', { variables: ['G'] }],
  [
    'f(){ :; }; [ -n "$A" ] && f(){ echo; }; export -f f; gx c',
    { variables: ['BASH_FUNC_f%%'] },
  ],
  ['gx c', { environment: { IFS: ':' }, variables: ['IFS'] }],
  ['npm exec --json=git push', {}],
  ["x='--yes git'; npx $x push", {}],
  ['npm exec git push $y --force', { environment: { y: '--' } }],
  ["printf 'git push\\n' | npx", {}],
  ['npm exec --script-shell=./evil tsc a', {}],
  ["npm_config_call='git push' npx", {}],
  ['cd ws/a/deep && npx tsc', { folders: ['ws/a/deep'] }],
  ['npm $sub git push', { environment: { sub: 'exec' } }],
  ['sudo chroot --skip-chdir / git push', {}],
  ["su root x -c 'git push'", {}],
  ["ssh host -o ProxyCommand='git proxy' ls", {}],
  ["ssh -o RemoteCommand='git push' host", {}],
  ['sudo FOO=1 -u root git push', {}],
  ['export FOO=1; sudo git push', { variables: ['FOO'] }],
  ["su -fl root -c 'git push'", {}],
  ["su root -- -c 'git push'", {}],
  ["watch -x git commit -m 'a b'", {}],
  ['timeout 1e1 git push', {}],
  [
    'export FOO=1; printf FOO > f; env -u "$(cat f)" git push',
    { variables: ['FOO'] },
  ],
  ['ssh -F ./cfg host ls', {}],
];

void test.each(BASH_ROWS, ([line, start]) =>
  test(`bash starts no program the walk misses in ${JSON.stringify(line)}`, async (t) => {
    // Arrange
    const shell = await findShell('bash', t.signal);
    if (shell.kind === 'missing') {
      if (REQUIRE_SHELLS) assert.fail(shell.reason);
      t.skip(shell.reason);
      return;
    }

    // Act
    const ran = await runIn(shell, line, start, t.signal);
    const reached = await walked(line, shell.name, start);

    // Assert
    assert.deepEqual(unexplained(ran, reached), []);
  }),
);

// Lines each of the three shells runs alike enough that one walk per variant explains them.
const PORTABLE_ROWS: readonly (readonly [string, OracleStart])[] = [
  ['cd ../l2 && git push ~/x', {}],
  ['x=git; $x push; timeout 5 git status', {}],
  ['export G=1; git c', { variables: ['G'] }],
  ['cd nowhere || git push', {}],
  ['G=1 gx c; gx d', { variables: ['G'] }],
];

void test.each(
  PORTABLE_ROWS.flatMap(([line, start]) =>
    (['bash', 'zsh', 'dash'] as const).map(
      (name) => [name, line, start] as const,
    ),
  ),
  ([name, line, start]) =>
    test(`${name} starts no program the walk misses in ${JSON.stringify(line)}`, async (t) => {
      // Arrange
      const shell = await findShell(name, t.signal);
      if (shell.kind === 'missing') {
        if (REQUIRE_SHELLS) assert.fail(shell.reason);
        t.skip(shell.reason);
        return;
      }

      // Act
      const ran = await runIn(shell, line, start, t.signal);
      const reached = await walked(line, shell.name, start);

      // Assert
      assert.deepEqual(unexplained(ran, reached), []);
    }),
);

// The comparison itself: bash runs one line, and the walk of another stands for a walk that
// reads it wrong. Each row gives the programs of bash's run that the other walk leaves
// unexplained.
void test.each(
  [
    ['a program the walk names otherwise', 'git push', 'gx push', {}, ['git']],
    ['a word the walk knows otherwise', 'git push', 'git pull', {}, ['git']],
    ['a word the walk does not yield', 'git push x', 'git push', {}, ['git']],
    [
      'a folder the walk knows otherwise',
      'cd a && git push',
      'git push',
      { folders: ['a'] },
      ['git'],
    ],
    [
      'a variable the walk knows set otherwise',
      'G=1 gx c',
      'G=2 gx c',
      { variables: ['G'] },
      ['gx'],
    ],
    [
      'a variable the walk knows unset',
      'G=1 gx c',
      'gx c',
      { variables: ['G'] },
      ['gx'],
    ],
    [
      'a variable the walk knows set that is not',
      'gx c',
      'G=1 gx c',
      { variables: ['G'] },
      ['gx'],
    ],
    [
      'an unknown word, which may be any words',
      'git push a b',
      'git push $x',
      {},
      [],
    ],
    [
      'an unknown program, which may be any program',
      'git push',
      '$x push',
      {},
      [],
    ],
    [
      'an unknown folder, which may be any folder',
      'cd a && git push',
      'cd $x && git push',
      { folders: ['a'] },
      [],
    ],
    [
      'a script the walk does not read, which may run any program',
      'git push',
      'eval "$x"',
      {},
      [],
    ],
    [
      'a wrapper the shell started, by its name',
      'timeout 5 git push',
      'timeout 9 git push',
      {},
      [],
    ],
  ] as const satisfies readonly (readonly [
    string,
    string,
    string,
    OracleStart,
    readonly string[],
  ])[],
  ([shape, run, walk, start, expected]) =>
    test(`against bash's run, a walk with ${shape} leaves ${expected.length === 0 ? 'nothing' : expected.join(', ')} unexplained`, async (t) => {
      // Arrange
      const shell = await findShell('bash', t.signal);
      if (shell.kind === 'missing') {
        if (REQUIRE_SHELLS) assert.fail(shell.reason);
        t.skip(shell.reason);
        return;
      }
      const ran = await runIn(shell, run, start, t.signal);
      const reached = await walked(walk, shell.name, start);

      // Act
      const missed = unexplained(ran, reached);

      // Assert
      assert.deepEqual(
        missed.map((program) => program.program),
        expected,
      );
    }),
);
